#!/usr/bin/env node
/**
 * prepare-local-runtimes.mjs — Closure 0.5.0 方案 A1 本地推理运行时准备与安全暂存工具
 *
 * 职责（方案 A1）：
 *   1. 安全拉取并缓存在仓库外的官方 `ggml-org/llama.cpp` `b12676` Windows x64 CPU 运行时
 *      (`llama-b12676-bin-win-cpu-x64.zip`)，强制校验精确字节数与 SHA-256，防 ZipSlip/符号链接/炸弹解压，
 *      生成并严格校验与 `apps/desktop/client/shell/main/model/localLlama/catalog.ts`
 *      (`localLlamaCatalogSchema`) 100% 一致的 `local-llama/catalog.json` + `local-llama/runtime/*`。
 *   2. 按 `--mode lite|full` 将目标资源安全暂存至 `apps/desktop/client/shell/resources/`：
 *      - `lite`（Lite / Portable Lite）：
 *        * `local-llama/catalog.json` + `local-llama/runtime/*`（从已校验缓存独立复制，保证 `nlink === 1`）
 *        * `local-embedding/runtime/node_modules`（NTFS 硬链优先，跨卷回退复制）
 *        * `local-embedding/notices`（NTFS 硬链优先）
 *        * 不包含 `local-embedding/model`、`reranker`、`mineru`、`worker`
 *      - `full`（Full / Portable Full）：
 *        * 以上全部 Lite 运行时 + `local-embedding/model` + `local-embedding/mineru` + 可选 `local-embedding/reranker`
 *        * 严格排除 `local-embedding/worker`（打包时由新编译的 `dist/main` 注入）
 *   3. `--unstage` 一键彻底还原 `apps/desktop/client/shell/resources/{local-llama,local-embedding}`，
 *      复核源目录 0 字节改动并保持 git 工作树干净。
 *
 * 防卡死三件套：
 *   - 实时无缓冲进度与心跳输出（每 5 秒或每 5000 文件；下载每 2 MiB 或 2 秒）
 *   - 内置耗时熔断（`--timeout`，`--dry-run` 默认 120s，其余默认 600s）
 *   - Windows 目录级 `realpathSync` 环路守卫 + 文件级 `lstatSync`（绝不对海量文件逐个 `realpath`）
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip, inflateRawSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// ── 单源锁定常量（严格对齐 packages/model-protocols + llamaRuntimeDownloader.ts + h2oCatalogPreset.ts）──
export const LLAMA_DECISION_SOURCE_REVISION = '3ba1ce0e28d991800e1585b7d3533f77213939d6';

export const OFFICIAL_LLAMA_RUNTIME_WIN32_X64 = Object.freeze({
  tag: 'b12676',
  buildId: 'ggml-org/llama.cpp@b12676',
  assetName: 'llama-b12676-bin-win-cpu-x64.zip',
  url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-win-cpu-x64.zip',
  expectedBytes: 25_216_675,
  expectedSha256: 'fdf78a3924fe92ccfb24af58544a6dccbc1feeb0587e77fca9ec3bef6737086c',
  target: Object.freeze({
    platform: 'win32',
    arch: 'x64',
    backend: 'cpu',
  }),
  executableName: 'llama-server.exe',
});

export const OFFICIAL_LLAMA_RUNTIME_MATRIX = Object.freeze({
  'win32-x64-cpu': Object.freeze({
    key: 'win32-x64-cpu',
    ...OFFICIAL_LLAMA_RUNTIME_WIN32_X64,
    archiveFormat: 'zip',
    checksumCalibrated: true,
    gpuLayers: 0,
  }),
  'linux-x64-cpu': Object.freeze({
    key: 'linux-x64-cpu',
    tag: 'b12676',
    buildId: 'ggml-org/llama.cpp@b12676',
    assetName: 'llama-b12676-bin-ubuntu-x64.tar.gz',
    archiveFormat: 'tar.gz',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-ubuntu-x64.tar.gz',
    checksumCalibrated: false,
    expectedBytes: null,
    expectedSha256: null,
    target: Object.freeze({ platform: 'linux', arch: 'x64', backend: 'cpu' }),
    executableName: 'llama-server',
    gpuLayers: 0,
  }),
  'linux-x64-vulkan': Object.freeze({
    key: 'linux-x64-vulkan',
    tag: 'b12676',
    buildId: 'ggml-org/llama.cpp@b12676',
    assetName: 'llama-b12676-bin-ubuntu-vulkan-x64.tar.gz',
    archiveFormat: 'tar.gz',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-ubuntu-vulkan-x64.tar.gz',
    checksumCalibrated: false,
    expectedBytes: null,
    expectedSha256: null,
    target: Object.freeze({ platform: 'linux', arch: 'x64', backend: 'vulkan' }),
    executableName: 'llama-server',
    gpuLayers: 99,
  }),
  'linux-arm64-cpu': Object.freeze({
    key: 'linux-arm64-cpu',
    tag: 'b12676',
    buildId: 'ggml-org/llama.cpp@b12676',
    assetName: 'llama-b12676-bin-ubuntu-arm64.tar.gz',
    archiveFormat: 'tar.gz',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-ubuntu-arm64.tar.gz',
    checksumCalibrated: false,
    expectedBytes: null,
    expectedSha256: null,
    target: Object.freeze({ platform: 'linux', arch: 'arm64', backend: 'cpu' }),
    executableName: 'llama-server',
    gpuLayers: 0,
  }),
  'darwin-arm64-metal': Object.freeze({
    key: 'darwin-arm64-metal',
    tag: 'b12676',
    buildId: 'ggml-org/llama.cpp@b12676',
    assetName: 'llama-b12676-bin-macos-arm64.zip',
    archiveFormat: 'zip',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-macos-arm64.zip',
    checksumCalibrated: false,
    expectedBytes: null,
    expectedSha256: null,
    target: Object.freeze({ platform: 'darwin', arch: 'arm64', backend: 'metal' }),
    executableName: 'llama-server',
    gpuLayers: 99,
  }),
  'darwin-x64-cpu': Object.freeze({
    key: 'darwin-x64-cpu',
    tag: 'b12676',
    buildId: 'ggml-org/llama.cpp@b12676',
    assetName: 'llama-b12676-bin-macos-x64.zip',
    archiveFormat: 'zip',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-macos-x64.zip',
    checksumCalibrated: false,
    expectedBytes: null,
    expectedSha256: null,
    target: Object.freeze({ platform: 'darwin', arch: 'x64', backend: 'cpu' }),
    executableName: 'llama-server',
    gpuLayers: 0,
  }),
});

const H2O_PRESET = Object.freeze({
  modelId: 'H2O-Lightning-4B-Q4_K_M',
  modelRevision: 'main',
  ggufFilename: 'h2o-lightning-4b-q4_k_m.gguf',
  licenseFilename: 'LICENSE',
  questionTypes: Object.freeze(['noul', 'choice', 'score']),
  maxChoices: 255,
  port: 38451,
  contextSize: 4096,
  defaultThreads: 4,
});

const ALLOWED_INITIAL_HOSTS = Object.freeze(['github.com']);
const ALLOWED_REDIRECT_HOSTS = Object.freeze([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const MAX_REDIRECTS = 5;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 256;
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES = 64 * 1024 * 1024;

const DEFAULT_CACHE_ROOT =
  process.env.CLOSURE_LOCAL_RUNTIMES_CACHE_DIR ||
  path.join(os.homedir(), '.cache', 'closure-local-runtimes');
export const DEFAULT_EMBEDDING_CACHE_SOURCE = path.join(
  os.homedir(),
  '.cache',
  'closure-local-runtimes',
  'local-embedding-0.5.0',
);
export const DEFAULT_RESEARCH_ENGINE_CACHE_SOURCE = path.join(
  os.homedir(),
  '.cache',
  'closure-local-runtimes',
  'research-engine-0.5.0',
);
const DEFAULT_SOURCE_ROOT =
  process.env.CLOSURE_LOCAL_EMBEDDING_SOURCE || DEFAULT_EMBEDDING_CACHE_SOURCE;
const DEFAULT_RESEARCH_ENGINE_DIR =
  process.env.CLOSURE_RESEARCH_ENGINE_DIR || DEFAULT_RESEARCH_ENGINE_CACHE_SOURCE;
const DEFAULT_DEST_ROOT = path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'shell', 'resources');

const MANAGED_TOP_DIRS = Object.freeze(['local-embedding', 'local-llama', 'research-engine']);
const EXCLUDED_SOURCE_SUBDIRS = Object.freeze(['local-embedding/worker']);

const MODE_EMBEDDING_SPECS = Object.freeze({
  lite: Object.freeze([
    { relPath: 'local-embedding/runtime/node_modules', kind: 'dir', required: true },
    { relPath: 'local-embedding/notices', kind: 'dir', required: true },
  ]),
  full: Object.freeze([
    { relPath: 'local-embedding/runtime/node_modules', kind: 'dir', required: true },
    { relPath: 'local-embedding/notices', kind: 'dir', required: true },
    { relPath: 'local-embedding/model', kind: 'dir', required: true },
    { relPath: 'local-embedding/mineru', kind: 'dir', required: true },
    { relPath: 'local-embedding/reranker', kind: 'dir', required: false },
  ]),
});

// ── 日志与超时熔断 ────────────────────────────────────────────────────────────

function log(line) {
  process.stdout.write(`${line}\n`);
}

function logErr(line) {
  process.stderr.write(`${line}\n`);
}

function formatSize(bytes) {
  const gib = bytes / 1024 ** 3;
  const mib = bytes / 1024 ** 2;
  if (gib >= 1) {
    return `${gib.toFixed(3)} GiB (${mib.toFixed(2)} MiB, ${bytes.toLocaleString('en-US')} B)`;
  }
  return `${mib.toFixed(2)} MiB (${bytes.toLocaleString('en-US')} B)`;
}

class TimeoutCircuitBreaker extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutCircuitBreaker';
  }
}

class HeartbeatGuard {
  constructor(timeoutSec, phase, intervalSec = 5, everyN = 5000) {
    this.timeoutMs = timeoutSec * 1000;
    this.phase = phase;
    this.intervalMs = intervalSec * 1000;
    this.everyN = everyN;
    this.startMs = Date.now();
    this.lastBeatMs = this.startMs;
    this.count = 0;
    this.bytesSeen = 0;
  }

  remainingMs() {
    if (this.timeoutMs <= 0) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.timeoutMs - (Date.now() - this.startMs));
  }

  check(currentPath = '') {
    const elapsedMs = Date.now() - this.startMs;
    if (this.timeoutMs > 0 && elapsedMs > this.timeoutMs) {
      throw new TimeoutCircuitBreaker(
        `[TIMEOUT] 阶段 '${this.phase}' 超过熔断上限 ${(this.timeoutMs / 1000).toFixed(1)}s ` +
          `(已耗时 ${(elapsedMs / 1000).toFixed(1)}s，已处理 ${this.count} 项)，卡点: ${currentPath}`,
      );
    }
  }

  tick(currentPath, addItems = 1, addBytes = 0) {
    this.count += addItems;
    this.bytesSeen += addBytes;
    const now = Date.now();
    const elapsedMs = now - this.startMs;
    if (this.timeoutMs > 0 && elapsedMs > this.timeoutMs) {
      throw new TimeoutCircuitBreaker(
        `[TIMEOUT] 阶段 '${this.phase}' 超过熔断上限 ${(this.timeoutMs / 1000).toFixed(1)}s ` +
          `(已耗时 ${(elapsedMs / 1000).toFixed(1)}s，已处理 ${this.count} 项)，卡点: ${currentPath}`,
      );
    }
    if (
      now - this.lastBeatMs >= this.intervalMs ||
      (addItems > 0 && this.everyN > 0 && this.count > 0 && this.count % this.everyN === 0)
    ) {
      const elapsedSec = Math.max(elapsedMs / 1000, 0.001);
      const rate = this.count / elapsedSec;
      const mib = this.bytesSeen / (1024 * 1024);
      log(
        `[heartbeat:${this.phase}] elapsed=${elapsedSec.toFixed(1)}s items=${this.count} ` +
          `size=${mib.toFixed(1)} MiB rate=${Math.round(rate)} items/s path=${currentPath}`,
      );
      this.lastBeatMs = now;
    }
  }
}

// ── 路径与文件系统安全守卫 ────────────────────────────────────────────────────

function normPath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function safeRealpath(p) {
  return normPath(realpathSync(p));
}

function assertPathsDisjoint(pathA, labelA, pathB, labelB) {
  const a = existsSync(pathA) ? safeRealpath(pathA) : normPath(pathA);
  const b = existsSync(pathB) ? safeRealpath(pathB) : normPath(pathB);
  if (a === b) {
    throw new Error(`安全阻断：${labelA} 与 ${labelB} 路径相同: ${a}`);
  }
  if (b.startsWith(`${a}${path.sep}`)) {
    throw new Error(`安全阻断：${labelB} 位于 ${labelA} 内部: ${b} in ${a}`);
  }
  if (a.startsWith(`${b}${path.sep}`)) {
    throw new Error(`安全阻断：${labelA} 位于 ${labelB} 内部: ${a} in ${b}`);
  }
}

function sameVolume(pathA, pathB) {
  if (process.platform === 'win32') {
    const rootA = path.parse(path.resolve(pathA)).root.toLowerCase();
    const rootB = path.parse(path.resolve(pathB)).root.toLowerCase();
    return Boolean(rootA && rootB && rootA === rootB);
  }
  try {
    return statSync(pathA).dev === statSync(pathB).dev;
  } catch {
    return false;
  }
}

function receiptPathFor(destRoot) {
  const norm = existsSync(destRoot) ? safeRealpath(destRoot) : normPath(destRoot);
  const digest = createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `closure-local-runtimes-receipt-${digest}.json`);
}

function computeFileSha256Sync(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

async function computeFileSha256Stream(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function scanDirFast(rootDir, guard) {
  let files = 0;
  let dirs = 0;
  let symlinksSkipped = 0;
  let totalBytes = 0;

  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { files: 0, dirs: 0, symlinksSkipped: 1, totalBytes: 0 };
  }

  const visitedRealDirs = new Set([safeRealpath(rootDir)]);
  const stack = [rootDir];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    dirs += 1;
    guard.tick(currentDir, 0, 0);
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinksSkipped += 1;
        guard.tick(fullPath, 1, 0);
        continue;
      }
      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        symlinksSkipped += 1;
        guard.tick(fullPath, 1, 0);
        continue;
      }
      if (st.isDirectory()) {
        const realSub = safeRealpath(fullPath);
        if (visitedRealDirs.has(realSub)) {
          symlinksSkipped += 1;
          continue;
        }
        visitedRealDirs.add(realSub);
        stack.push(fullPath);
      } else if (st.isFile()) {
        files += 1;
        totalBytes += st.size;
        guard.tick(fullPath, 1, st.size);
      }
    }
  }

  return { files, dirs, symlinksSkipped, totalBytes };
}

function linkOrCopyFile(srcFile, dstFile, preferHardlink) {
  if (preferHardlink) {
    try {
      linkSync(srcFile, dstFile);
      return { mode: 'hardlink', fallbackReason: null };
    } catch (err) {
      copyFileSync(srcFile, dstFile);
      return { mode: 'copy', fallbackReason: err instanceof Error ? err.message : String(err) };
    }
  }
  copyFileSync(srcFile, dstFile);
  return { mode: 'copy', fallbackReason: null };
}

function stageDirectory(srcRoot, dstRoot, preferHardlink, guard, options = {}) {
  const allowMacDylibSymlinks = Boolean(options?.allowMacDylibSymlinks);
  const stats = {
    files: 0,
    dirs: 0,
    symlinksSkipped: 0,
    totalBytes: 0,
    hardlinked: 0,
    copied: 0,
    fallbackReasons: [],
  };

  const visitedRealDirs = new Set([safeRealpath(srcRoot)]);
  const stack = [[srcRoot, dstRoot, '']];

  while (stack.length > 0) {
    const [curSrc, curDst, relPrefix] = stack.pop();
    mkdirSync(curDst, { recursive: true });
    stats.dirs += 1;
    guard.tick(curDst, 0, 0);

    const entries = readdirSync(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const srcEntry = path.join(curSrc, entry.name);
      const dstEntry = path.join(curDst, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = lstatSync(srcEntry);
      if (entry.isSymbolicLink() || st.isSymbolicLink()) {
        if (allowMacDylibSymlinks) {
          const dylibLink = inspectMacDylibVersionSymlink(srcRoot, relPath);
          if (dylibLink.allowed) {
            try {
              symlinkSync(dylibLink.rawTarget, dstEntry);
            } catch {
              copyFileSync(dylibLink.realTarget, dstEntry);
            }
            stats.copied += 1;
            stats.files += 1;
            stats.totalBytes += dylibLink.targetStat.size;
            guard.tick(dstEntry, 1, dylibLink.targetStat.size);
            continue;
          }
        }
        stats.symlinksSkipped += 1;
        continue;
      }
      if (st.isDirectory()) {
        const realSub = safeRealpath(srcEntry);
        if (visitedRealDirs.has(realSub)) {
          stats.symlinksSkipped += 1;
          continue;
        }
        visitedRealDirs.add(realSub);
        stack.push([srcEntry, dstEntry, relPath]);
      } else if (st.isFile()) {
        const res = linkOrCopyFile(srcEntry, dstEntry, preferHardlink);
        if (res.mode === 'hardlink') {
          stats.hardlinked += 1;
        } else {
          stats.copied += 1;
          if (res.fallbackReason && stats.fallbackReasons.length < 5) {
            stats.fallbackReasons.push(res.fallbackReason);
          }
        }
        stats.files += 1;
        stats.totalBytes += st.size;
        guard.tick(dstEntry, 1, st.size);
      }
    }
  }

  return stats;
}

function removeTreeSafely(targetDir, guard) {
  let removedFiles = 0;
  let removedDirs = 0;

  const rootStat = lstatSync(targetDir);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`安全阻断：拒绝删除符号链接/重解析点目录: ${targetDir}`);
  }
  if (!rootStat.isDirectory()) {
    unlinkSync(targetDir);
    return { removedFiles: 1, removedDirs: 0 };
  }

  // 后序遍历删除：先删子文件与子目录，再 rmdir
  const stack = [[targetDir, false]];
  while (stack.length > 0) {
    const [dir, visited] = stack.pop();
    if (visited) {
      rmdirSync(dir);
      removedDirs += 1;
      continue;
    }
    stack.push([dir, true]);
    const entries = readdirSync(dir, { withFileTypes: true });
    // Phase 1 (read-only): validate all symlinks in this directory while every target file
    // and intermediate symlink is still intact (CMake multi-hop .dylib chains such as
    // libllama.0.0.12676.dylib <- libllama.0.dylib <- libllama.dylib sort target-first).
    const allowedSymlinks = [];
    const regularFiles = [];
    const subDirs = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const relToRoot = path.relative(targetDir, full).replace(/\\/g, '/');
        if (!inspectMacDylibVersionSymlink(targetDir, relToRoot).allowed) {
          throw new Error(`安全阻断：暂存目录内出现意外符号链接，拒绝删除: ${full}`);
        }
        allowedSymlinks.push(full);
      } else if (st.isDirectory()) {
        subDirs.push(full);
      } else {
        regularFiles.push(full);
      }
    }
    // Phase 2: unlink validated symlinks first, then delete regular files and descend.
    for (const linkPath of allowedSymlinks) {
      unlinkSync(linkPath);
      removedFiles += 1;
      guard.tick(linkPath, 1, 0);
    }
    for (const filePath of regularFiles) {
      unlinkSync(filePath);
      removedFiles += 1;
      guard.tick(filePath, 1, 0);
    }
    for (const subDir of subDirs) {
      stack.push([subDir, false]);
    }
  }

  return { removedFiles, removedDirs };
}

// ── 安全下载与纯 Node ZIP 解压（零外部依赖，含 CRC-32 + ZipSlip + 符号链接 + 大小上限防护）──

function isAllowedHost(hostname, allowlist) {
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  return allowlist.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

function assertAllowedHttpsUrl(rawUrl, allowlist) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new Error(`非法下载 URL: ${rawUrl}`, { cause: err });
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`拒绝非 HTTPS 下载地址: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`拒绝携带凭据的下载地址: ${rawUrl}`);
  }
  if (!isAllowedHost(parsed.hostname, allowlist)) {
    throw new Error(`下载地址主机 "${parsed.hostname}" 不在受信任白名单内`);
  }
  return parsed.href;
}

async function downloadVerifiedArchive(artifact, zipDestPath, guard) {
  const partPath = `${zipDestPath}.${randomUUID()}.part`;
  mkdirSync(path.dirname(zipDestPath), { recursive: true });

  let currentUrl = artifact.url;
  let response = null;
  let out = null;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      guard.check(currentUrl);
      const allowlist = hop === 0 ? ALLOWED_INITIAL_HOSTS : ALLOWED_REDIRECT_HOSTS;
      const safeUrl = assertAllowedHttpsUrl(currentUrl, allowlist);
      const remaining = guard.remainingMs();
      const controller = new AbortController();
      const timer = Number.isFinite(remaining)
        ? setTimeout(
            () => controller.abort(new TimeoutCircuitBreaker(`下载超时: ${safeUrl}`)),
            remaining,
          )
        : null;

      try {
        response = await fetch(safeUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { 'User-Agent': 'Closure-Release-Prep/0.5.0' },
        });
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(`HTTP ${response.status} 重定向缺少 Location 头`);
        }
        currentUrl = new URL(location, safeUrl).href;
        continue;
      }

      if (!response.ok || !response.body) {
        throw new Error(`下载失败 HTTP ${response.status} (${response.statusText}): ${safeUrl}`);
      }
      break;
    }

    if (!response || !response.ok || !response.body) {
      throw new Error(`下载超过最大重定向次数 (${MAX_REDIRECTS})`);
    }

    const headerLen = Number(response.headers.get('content-length') || 0);
    const totalExpected = headerLen > 0 ? headerLen : artifact.expectedBytes;
    if (headerLen > MAX_ARCHIVE_BYTES) {
      throw new Error(`远端声明体积 ${headerLen} B 超过安全上限 ${MAX_ARCHIVE_BYTES} B`);
    }

    const hash = createHash('sha256');
    out = createWriteStream(partPath);
    let received = 0;
    let lastReportBytes = 0;
    let lastReportMs = Date.now();
    const startMs = lastReportMs;

    log(
      `[download] 开始下载 ${artifact.assetName} (${formatSize(totalExpected)}) -> ${zipDestPath}`,
    );

    const reader = response.body.getReader();
    try {
      while (true) {
        guard.check(artifact.assetName);
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        received += chunk.length;
        if (received > MAX_ARCHIVE_BYTES) {
          throw new Error(`下载流超出安全体积上限 ${MAX_ARCHIVE_BYTES} B`);
        }
        hash.update(chunk);
        if (!out.write(chunk)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              out.off('error', onError);
              resolve();
            };
            const onError = (err) => {
              out.off('drain', onDrain);
              reject(err);
            };
            out.once('drain', onDrain);
            out.once('error', onError);
          });
        }
        const now = Date.now();
        if (received - lastReportBytes >= 2 * 1024 * 1024 || now - lastReportMs >= 2000) {
          const pct = totalExpected > 0 ? ((received / totalExpected) * 100).toFixed(1) : '?';
          const mbps = received / (1024 * 1024) / Math.max((now - startMs) / 1000, 0.001);
          log(
            `[download] ${artifact.assetName}: ${(received / (1024 * 1024)).toFixed(2)} / ` +
              `${(totalExpected / (1024 * 1024)).toFixed(2)} MiB (${pct}%, ${mbps.toFixed(2)} MiB/s)`,
          );
          lastReportBytes = received;
          lastReportMs = now;
        }
      }
    } finally {
      reader.releaseLock();
    }

    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });

    const actualSha256 = hash.digest('hex');
    if (received !== artifact.expectedBytes) {
      throw new Error(`归档字节数不匹配：expected=${artifact.expectedBytes}, actual=${received}`);
    }
    if (actualSha256 !== artifact.expectedSha256) {
      throw new Error(
        `归档 SHA-256 校验失败：expected=${artifact.expectedSha256}, actual=${actualSha256}`,
      );
    }

    if (existsSync(zipDestPath)) {
      rmSync(zipDestPath, { force: true });
    }
    renameSync(partPath, zipDestPath);
    log(
      `[download] 校验通过: ${artifact.assetName} (${received.toLocaleString('en-US')} B, sha256=${actualSha256})`,
    );
    return { bytes: received, sha256: actualSha256 };
  } catch (err) {
    if (out) {
      await new Promise((resolve) => {
        if (out.closed) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1000);
        timer.unref?.();
        out.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        out.destroy();
      });
    }
    try {
      rmSync(partPath, { force: true });
    } catch {
      // 避免清理残留失败（如 EBUSY）掩盖原始下载或校验异常
    }
    throw err;
  }
}

// 标准 IEEE 802.3 CRC-32 表（用于逐文件校验 ZIP 解压完整性）
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function assertSafeZipRelativePath(rawName) {
  if (!rawName || typeof rawName !== 'string') {
    throw new Error('ZIP 包含空路径条目');
  }
  if (rawName.includes('\0') || rawName.includes('\\') || rawName.includes(':')) {
    throw new Error(`ZIP 包含非法路径字符: ${rawName}`);
  }
  const normalized = rawName.endsWith('/') ? rawName.slice(0, -1) : rawName;
  if (!normalized || normalized.startsWith('/')) {
    throw new Error(`ZIP 包含绝对或空路径: ${rawName}`);
  }
  const parts = normalized.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`ZIP 包含路径穿越段: ${rawName}`);
  }
  return { posixPath: normalized, isDir: rawName.endsWith('/') };
}

function assertNoSymlinkEscapeInExtract(resolvedRoot, normalizedRootPrefix, segments) {
  let cursor = resolvedRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`安全阻断：ZIP 解压目标路径包含符号链接: ${cursor}`);
    }
    const realCursor = safeRealpath(cursor);
    if (!realCursor.startsWith(normalizedRootPrefix)) {
      throw new Error(`安全阻断：ZIP 解压目标路径经软链/挂载点越出目标目录: ${cursor}`);
    }
  }
}

const POSIX_ZIP_CREATOR_OS = new Set([3, 19]); // 3 = UNIX, 19 = macOS / Darwin (Apple ditto)
const MACOS_DYLIB_RE = /\.dylib$/i;

export function shouldApplyZipUnixExecMode(creatorOs, externalAttr) {
  if (!POSIX_ZIP_CREATOR_OS.has(creatorOs)) return false;
  const unixPermBits = (externalAttr >>> 16) & 0o777;
  return (unixPermBits & 0o111) !== 0;
}

/**
 * Validates a macOS sibling versioned `.dylib` symlink (e.g. `libllama.0.dylib -> libllama.dylib`):
 * - Link name and raw target must end with `.dylib`
 * - Raw target must be a single sibling filename (no `/`, `\`, or absolute path)
 * - Resolved real target must stay strictly inside `runtimeRoot` AND in the exact same directory
 * - Resolved real target must be a non-empty regular `.dylib` file (never a directory or escape)
 */
export function inspectMacDylibVersionSymlink(runtimeRoot, entryRelativePath, deps = null) {
  if (!entryRelativePath || !MACOS_DYLIB_RE.test(entryRelativePath)) {
    return { allowed: false };
  }
  const lstatFn = deps?.lstatSync ?? lstatSync;
  const readlinkFn = deps?.readlinkSync ?? readlinkSync;
  const realpathFn = deps?.realpathSync ?? realpathSync;
  const fullEntryPath = path.join(runtimeRoot, ...entryRelativePath.split('/'));
  try {
    const linkStat = lstatFn(fullEntryPath);
    if (!linkStat.isSymbolicLink()) return { allowed: false };

    const rawTarget = readlinkFn(fullEntryPath);
    if (
      !rawTarget ||
      path.isAbsolute(rawTarget) ||
      rawTarget.includes('/') ||
      rawTarget.includes('\\')
    ) {
      return { allowed: false };
    }
    if (!MACOS_DYLIB_RE.test(rawTarget)) return { allowed: false };

    const realRoot = realpathFn(runtimeRoot);
    const realEntryDir = realpathFn(path.dirname(fullEntryPath));
    const realTarget = realpathFn(fullEntryPath);

    if (normPath(path.dirname(realTarget)) !== normPath(realEntryDir)) {
      return { allowed: false };
    }
    const relToRoot = path.relative(realRoot, realTarget);
    if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      return { allowed: false };
    }

    const targetStat = lstatFn(realTarget);
    if (
      !targetStat.isFile() ||
      targetStat.isSymbolicLink() ||
      targetStat.isDirectory() ||
      targetStat.size <= 0
    ) {
      return { allowed: false };
    }
    return { allowed: true, rawTarget, realTarget, targetStat };
  } catch {
    return { allowed: false };
  }
}

export function extractVerifiedZipSafe(zipPath, extractDir, guard = { check() {}, tick() {} }) {
  const buf = readFileSync(zipPath);
  if (buf.length < 22) {
    throw new Error('无效 ZIP 文件（过短）');
  }

  // 从文件尾逆向查找 EOCD (0x06054b50)
  const minEocdOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocdOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP 缺少 End-Of-Central-Directory (EOCD) 记录');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 条目数越界: ${totalEntries} (上限 ${MAX_ZIP_ENTRIES})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('ZIP Central Directory 偏移越界');
  }

  mkdirSync(extractDir, { recursive: true });
  const resolvedExtractRoot = realpathSync(extractDir);
  const realExtractRoot = normPath(resolvedExtractRoot);
  const realExtractPrefix = realExtractRoot.endsWith(path.sep)
    ? realExtractRoot
    : `${realExtractRoot}${path.sep}`;
  const seenLowerPaths = new Set();
  let totalUncompressed = 0;
  let offset = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    guard.check(`zip-entry-${i}`);
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`ZIP Central Directory 头签名异常 at ${offset}`);
    }
    const versionMadeBy = buf.readUInt16LE(offset + 4);
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const expectedCrc = buf.readUInt32LE(offset + 16);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const externalAttr = buf.readUInt32LE(offset + 38);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    if ((flags & 0x1) !== 0) {
      throw new Error('拒绝加密的 ZIP 条目');
    }

    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;

    // 检查 Unix/Darwin 符号链接模式位 (0o120000; creatorOs 3=UNIX, 19=macOS/Darwin)
    const creatorOs = versionMadeBy >>> 8;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (POSIX_ZIP_CREATOR_OS.has(creatorOs) && unixMode === 0o120000) {
      throw new Error(`安全阻断：ZIP 内包含符号链接条目: ${rawName}`);
    }

    const { posixPath, isDir } = assertSafeZipRelativePath(rawName);
    const segments = posixPath.split('/');
    const destPath = path.resolve(resolvedExtractRoot, ...segments);
    if (!normPath(destPath).startsWith(realExtractPrefix)) {
      throw new Error(`安全阻断：ZIP 条目越出目标目录: ${rawName}`);
    }
    assertNoSymlinkEscapeInExtract(resolvedExtractRoot, realExtractPrefix, segments);

    if (isDir) {
      mkdirSync(destPath, { recursive: true });
      const realDir = safeRealpath(destPath);
      if (!realDir.startsWith(realExtractPrefix)) {
        throw new Error(`安全阻断：ZIP 目录越出目标目录: ${rawName}`);
      }
      continue;
    }

    const lowerKey = posixPath.toLowerCase();
    if (seenLowerPaths.has(lowerKey)) {
      throw new Error(`安全阻断：ZIP 含大小写冲突重复文件: ${posixPath}`);
    }
    seenLowerPaths.add(lowerKey);

    if (uncompSize > MAX_SINGLE_ENTRY_BYTES) {
      throw new Error(
        `ZIP 单文件超限: ${posixPath} (${uncompSize} B > ${MAX_SINGLE_ENTRY_BYTES} B)`,
      );
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 解压总大小超限 (${totalUncompressed} B > ${MAX_UNCOMPRESSED_BYTES} B)`);
    }

    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP Local File Header 签名异常: ${posixPath}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP 条目数据越界: ${posixPath}`);
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      data = inflateRawSync(compressed, { maxOutputLength: MAX_SINGLE_ENTRY_BYTES });
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method}): ${posixPath}`);
    }

    if (data.length !== uncompSize) {
      throw new Error(
        `ZIP 解压大小不匹配 (${posixPath}): expected=${uncompSize}, actual=${data.length}`,
      );
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `ZIP CRC-32 校验失败 (${posixPath}): expected=${expectedCrc.toString(16)}, actual=${actualCrc.toString(16)}`,
      );
    }

    const destParent = path.dirname(destPath);
    mkdirSync(destParent, { recursive: true });
    const realParent = safeRealpath(destParent);
    if (realParent !== realExtractRoot && !realParent.startsWith(realExtractPrefix)) {
      throw new Error(`安全阻断：ZIP 目标父目录越出目标目录: ${rawName}`);
    }
    assertNoSymlinkEscapeInExtract(resolvedExtractRoot, realExtractPrefix, segments);
    writeFileSync(destPath, data);
    if (process.platform !== 'win32' && shouldApplyZipUnixExecMode(creatorOs, externalAttr)) {
      chmodSync(destPath, 0o755);
    }
    guard.tick(posixPath, 1, data.length);
  }

  return { entryCount: seenLowerPaths.size, totalUncompressed };
}

// ── 通用安全 TAR (.tar.gz / .tar.xz) 流式解压与同目录 SONAME 软链实体化 ─────────

const TAR_BLOCK_BYTES = 512;
const TAR_XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const LINUX_SONAME_RE = /^lib[\w.-]+\.so(?:\.\d+)*$/;
const MACOS_DYLIB_SONAME_RE = /^lib[\w.-]+\.dylib$/;
const MAX_TAR_PAX_BYTES = 1024 * 1024;
const MAX_TAR_GNU_LONG_BYTES = 64 * 1024;
const MAX_TAR_SONAME_HOPS = 8;

export function detectArchiveFormat(archivePath) {
  try {
    const fd = openSync(archivePath, 'r');
    try {
      const buf = Buffer.alloc(16);
      const n = readSync(fd, buf, 0, 16, 0);
      if (
        n >= 4 &&
        buf[0] === 0x50 &&
        buf[1] === 0x4b &&
        (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)
      ) {
        return 'zip';
      }
      if (n >= 6 && buf.subarray(0, 6).equals(TAR_XZ_MAGIC)) return 'tar.xz';
      if (n >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return 'tar.gz';
    } finally {
      closeSync(fd);
    }
  } catch {
    // fall back to extension
  }
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
  if (lower.endsWith('.zip')) return 'zip';
  return null;
}

function isZeroTarBlock(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readTarStr(buf, start, end) {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function parseTarOctalField(buf, start, end, field) {
  const raw = readTarStr(buf, start, end).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`TAR 头字段 ${field} 非法八进制: ${raw.slice(0, 24)}`);
  const val = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(val) || val < 0) throw new Error(`TAR 头字段 ${field} 越界`);
  return val;
}

function parseTarSizeField(buf, start, end) {
  const first = buf[start];
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) throw new Error('TAR 条目声明了负长度');
    let v = BigInt(first & 0x7f);
    for (let i = start + 1; i < end; i += 1) v = (v << 8n) | BigInt(buf[i]);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('TAR 条目大小超出安全整数范围');
    return Number(v);
  }
  return parseTarOctalField(buf, start, end, 'size');
}

function verifyTarChecksum(block) {
  const expected = parseTarOctalField(block, 148, 156, 'checksum');
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
    const b = i >= 148 && i < 156 ? 0x20 : block[i];
    unsignedSum += b;
    signedSum += b > 127 ? b - 256 : b;
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new Error('TAR 头校验和不匹配');
  }
}

function parseTarPaxPayload(buf) {
  const attrs = {};
  let offset = 0;
  while (offset < buf.length) {
    const sp = buf.indexOf(0x20, offset);
    if (sp <= offset) throw new Error('TAR PAX 扩展头格式错误');
    const len = Number.parseInt(buf.subarray(offset, sp).toString('ascii'), 10);
    if (
      !Number.isSafeInteger(len) ||
      len <= sp - offset + 1 ||
      offset + len > buf.length ||
      buf[offset + len - 1] !== 0x0a
    ) {
      throw new Error('TAR PAX 扩展头长度越界');
    }
    const kv = buf.subarray(sp + 1, offset + len - 1);
    const eq = kv.indexOf(0x3d);
    if (eq <= 0) throw new Error('TAR PAX 扩展头缺少键值分隔符');
    const key = kv.subarray(0, eq).toString('utf8');
    const val = kv.subarray(eq + 1).toString('utf8');
    if (key === 'path') attrs.path = val;
    else if (key === 'linkpath') attrs.linkpath = val;
    else if (key === 'size') {
      if (!/^\d+$/.test(val)) throw new Error('TAR PAX size 字段非法');
      attrs.size = Number.parseInt(val, 10);
    }
    offset += len;
  }
  return attrs;
}

function normalizeTarEntryRelPath(rawName, isDir) {
  if (!rawName || typeof rawName !== 'string') throw new Error('TAR 包含空路径条目');
  if (
    rawName.includes('\0') ||
    rawName.includes('\\') ||
    rawName.includes(':') ||
    rawName.startsWith('/')
  ) {
    throw new Error(`安全阻断：TAR 包含绝对路径或非法字符: ${rawName}`);
  }
  let trimmed = rawName;
  if (isDir) {
    while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  } else if (trimmed.endsWith('/')) {
    throw new Error(`安全阻断：TAR 非目录条目以斜杠结尾: ${rawName}`);
  }
  if (trimmed === '.' || trimmed === '') {
    if (isDir) return { rootDir: true };
    throw new Error(`安全阻断：TAR 包含非法根路径条目: ${rawName}`);
  }
  while (trimmed.startsWith('./')) trimmed = trimmed.slice(2);
  if (trimmed === '.' || trimmed === '') {
    if (isDir) return { rootDir: true };
    throw new Error(`安全阻断：TAR 包含非法路径条目: ${rawName}`);
  }
  if (trimmed.startsWith('/')) throw new Error(`安全阻断：TAR 包含绝对路径: ${rawName}`);
  const segments = trimmed.split('/');
  if (segments.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`安全阻断：TAR 包含路径穿越段: ${rawName}`);
  }
  return { rootDir: false, posixPath: segments.join('/'), segments };
}

function isAllowedSameDirSonamePair(linkBase, targetBase) {
  return (
    (LINUX_SONAME_RE.test(linkBase) && LINUX_SONAME_RE.test(targetBase)) ||
    (MACOS_DYLIB_SONAME_RE.test(linkBase) && MACOS_DYLIB_SONAME_RE.test(targetBase))
  );
}

export async function extractVerifiedTarSafe(
  archivePath,
  extractDir,
  guard = { check() {}, tick() {} },
  options = {},
) {
  const format = options.format ?? detectArchiveFormat(archivePath);
  if (format !== 'tar.gz' && format !== 'tar.xz') {
    throw new Error(`不支持的 TAR 归档格式: ${archivePath}`);
  }
  const maxEntries = options.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxSingleEntryBytes = options.maxSingleEntryBytes ?? MAX_SINGLE_ENTRY_BYTES;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES;
  const materializeSoname = options.materializeSameDirSonameSymlinks !== false;
  const xzExecutable = options.xzExecutable ?? 'xz';
  const xzTimeoutMs = options.xzTimeoutMs ?? 120_000;

  mkdirSync(extractDir, { recursive: true });
  const resolvedExtractRoot = realpathSync(extractDir);
  const realExtractRoot = normPath(resolvedExtractRoot);
  const realExtractPrefix = realExtractRoot.endsWith(path.sep)
    ? realExtractRoot
    : `${realExtractRoot}${path.sep}`;

  let sourceStream;
  let cleanupSource = () => {};
  let waitSourceExit = async () => {};

  if (format === 'tar.gz') {
    const fileStream = createReadStream(archivePath);
    const gunzip = createGunzip();
    fileStream.on('error', (err) => gunzip.destroy(err));
    fileStream.pipe(gunzip);
    sourceStream = gunzip;
    cleanupSource = () => {
      fileStream.destroy();
      gunzip.destroy();
    };
  } else {
    const child = spawn(xzExecutable, ['-dc', '--', archivePath], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderrText = '';
    child.stderr.on('data', (c) => {
      if (stderrText.length < 512)
        stderrText += c.toString('utf8').slice(0, 512 - stderrText.length);
    });
    let killedByCaller = false;
    let timedOut = false;
    let spawnErr = null;
    const killChild = () => {
      killedByCaller = true;
      try {
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, xzTimeoutMs);
    timer.unref?.();
    const exitPromise = new Promise((resolve, reject) => {
      child.once('error', (err) => {
        clearTimeout(timer);
        spawnErr =
          err.code === 'ENOENT'
            ? new Error(
                `tar-xz-unavailable: 系统缺少 "${xzExecutable}" 可执行文件，无法解压 .tar.xz 归档`,
              )
            : new Error(`启动 "${xzExecutable}" 解压 .tar.xz 失败: ${err.message}`);
        child.stdout.destroy(spawnErr);
        reject(spawnErr);
      });
      child.once('close', (code, sig) => {
        clearTimeout(timer);
        if (spawnErr) return reject(spawnErr);
        if (timedOut) return reject(new Error(`xz 解压超时 (${xzTimeoutMs}ms)`));
        if (killedByCaller) return resolve();
        if (code !== 0 || sig !== null) {
          return reject(
            new Error(`xz 解压失败 (code=${code}, signal=${sig}): ${stderrText.trim()}`),
          );
        }
        resolve();
      });
    });
    exitPromise.catch(() => {});
    sourceStream = child.stdout;
    cleanupSource = () => {
      killChild();
      child.stdout.destroy();
    };
    waitSourceExit = () => exitPromise;
  }

  const maxStreamBytes = maxUncompressedBytes + Math.max(maxEntries, 16) * 2048 + 4 * 1024 * 1024;
  let buffered = Buffer.alloc(0);
  let streamBytesSeen = 0;
  let totalUncompressed = 0;
  let realEntries = 0;
  let zeroBlocks = 0;
  let ended = false;
  let globalPax = {};
  let nextPax = null;
  let nextLongName = null;
  let nextLongLink = null;
  let active = null;

  const seenLowerPaths = new Set();
  const extractedFiles = new Map();
  const pendingSymlinks = new Map();

  const abortActive = () => {
    if (active?.ws) {
      active.ws.destroy();
    }
    if (active?.partPath) {
      try {
        rmSync(active.partPath, { force: true });
      } catch {
        /* ignore */
      }
    }
    active = null;
  };

  const finishActive = async (item) => {
    if (item.kind === 'meta') {
      const payload = Buffer.concat(item.chunks);
      if (item.type === 'x') nextPax = parseTarPaxPayload(payload);
      else if (item.type === 'g') globalPax = { ...globalPax, ...parseTarPaxPayload(payload) };
      else if (item.type === 'L') nextLongName = payload.toString('utf8').replace(/\0+$/, '');
      else if (item.type === 'K') nextLongLink = payload.toString('utf8').replace(/\0+$/, '');
      return;
    }
    if (item.kind === 'file') {
      if (item.streamErr) throw item.streamErr;
      await new Promise((resolve, reject) => item.ws.end((err) => (err ? reject(err) : resolve())));
      renameSync(item.partPath, item.destPath);
      if (process.platform !== 'win32' && item.execMode) {
        chmodSync(item.destPath, 0o755);
      }
      extractedFiles.set(item.posixPath, {
        destPath: item.destPath,
        size: item.size,
        execMode: item.execMode,
      });
      guard.tick(item.posixPath, 1, item.size);
    }
  };

  try {
    for await (const rawChunk of sourceStream) {
      guard.check('tar-stream');
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      streamBytesSeen += chunk.length;
      if (streamBytesSeen > maxStreamBytes) {
        throw new Error(`安全阻断：TAR 解压流超过安全上限 ${maxStreamBytes} B`);
      }
      if (ended) {
        for (let i = 0; i < chunk.length; i += 1) {
          if (chunk[i] !== 0)
            throw new Error('tar-invalid-archive: TAR 结束标记后出现非零垃圾数据');
        }
        continue;
      }
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);

      while (buffered.length > 0 && !ended) {
        if (!active) {
          if (buffered.length < TAR_BLOCK_BYTES) break;
          const block = buffered.subarray(0, TAR_BLOCK_BYTES);
          buffered = buffered.subarray(TAR_BLOCK_BYTES);
          if (isZeroTarBlock(block)) {
            zeroBlocks += 1;
            if (zeroBlocks >= 2) ended = true;
            continue;
          }
          if (zeroBlocks > 0) throw new Error('TAR 零块后出现非法数据头');
          verifyTarChecksum(block);
          const headerName = readTarStr(block, 0, 100);
          const mode = parseTarOctalField(block, 100, 108, 'mode');
          const headerSize = parseTarSizeField(block, 124, 136);
          const typeByte = block[156];
          const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
          const headerLink = readTarStr(block, 157, 257);
          const magic = readTarStr(block, 257, 263);
          const prefix = magic.startsWith('ustar') ? readTarStr(block, 345, 500) : '';
          const padFor = (sz) =>
            sz % TAR_BLOCK_BYTES === 0 ? 0 : TAR_BLOCK_BYTES - (sz % TAR_BLOCK_BYTES);

          if (typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L' || typeFlag === 'K') {
            const cap =
              typeFlag === 'x' || typeFlag === 'g' ? MAX_TAR_PAX_BYTES : MAX_TAR_GNU_LONG_BYTES;
            if (headerSize > cap) throw new Error(`TAR 元数据头 (${typeFlag}) 超限`);
            active = {
              kind: 'meta',
              type: typeFlag,
              remainingData: headerSize,
              remainingPad: padFor(headerSize),
              chunks: [],
            };
            if (headerSize === 0) {
              const f = active;
              active = null;
              await finishActive(f);
            }
            continue;
          }

          const pax = nextPax ? { ...globalPax, ...nextPax } : globalPax;
          const rawName =
            pax.path ?? nextLongName ?? (prefix ? `${prefix}/${headerName}` : headerName);
          const rawLink = pax.linkpath ?? nextLongLink ?? headerLink;
          const size = pax.size ?? headerSize;
          nextPax = null;
          nextLongName = null;
          nextLongLink = null;

          if (typeFlag !== '0' && typeFlag !== '5' && typeFlag !== '2') {
            throw new Error(`安全阻断：TAR 包含不支持的条目类型 "${typeFlag}": ${rawName}`);
          }
          const norm = normalizeTarEntryRelPath(rawName, typeFlag === '5');
          if (norm.rootDir) continue;
          const { posixPath, segments } = norm;

          realEntries += 1;
          if (realEntries > maxEntries) {
            throw new Error(`安全阻断：TAR 条目数超出上限 (${maxEntries})`);
          }

          if (typeFlag === '2') {
            if (!materializeSoname)
              throw new Error(`安全阻断：TAR 内包含符号链接条目: ${posixPath}`);
            if (
              !rawLink ||
              rawLink.includes('\0') ||
              rawLink.includes('\\') ||
              rawLink.includes(':') ||
              rawLink.startsWith('/')
            ) {
              throw new Error(`安全阻断：TAR 符号链接目标非法: ${posixPath} -> ${rawLink}`);
            }
            const cleanTarget = rawLink.startsWith('./') ? rawLink.slice(2) : rawLink;
            if (
              !cleanTarget ||
              cleanTarget === '.' ||
              cleanTarget === '..' ||
              cleanTarget.includes('/')
            ) {
              throw new Error(`安全阻断：TAR 拒绝跨目录符号链接: ${posixPath} -> ${rawLink}`);
            }
            const linkBase = segments[segments.length - 1];
            if (!isAllowedSameDirSonamePair(linkBase, cleanTarget)) {
              throw new Error(`安全阻断：TAR 拒绝非 SONAME 符号链接: ${posixPath} -> ${rawLink}`);
            }
            const lowerKey = posixPath.toLowerCase();
            if (seenLowerPaths.has(lowerKey))
              throw new Error(`安全阻断：TAR 含大小写冲突重复条目: ${posixPath}`);
            seenLowerPaths.add(lowerKey);
            const dirPosix = segments.length > 1 ? segments.slice(0, -1).join('/') : '';
            pendingSymlinks.set(posixPath, {
              posixPath,
              segments,
              targetPosix: dirPosix ? `${dirPosix}/${cleanTarget}` : cleanTarget,
            });
            continue;
          }

          const destPath = path.resolve(resolvedExtractRoot, ...segments);
          if (!normPath(destPath).startsWith(realExtractPrefix)) {
            throw new Error(`安全阻断：TAR 条目越出目标目录: ${posixPath}`);
          }
          assertNoSymlinkEscapeInExtract(resolvedExtractRoot, realExtractPrefix, segments);

          if (typeFlag === '5') {
            mkdirSync(destPath, { recursive: true });
            if (!safeRealpath(destPath).startsWith(realExtractPrefix)) {
              throw new Error(`安全阻断：TAR 目录越出目标目录: ${posixPath}`);
            }
            continue;
          }

          const lowerKey = posixPath.toLowerCase();
          if (seenLowerPaths.has(lowerKey))
            throw new Error(`安全阻断：TAR 含大小写冲突重复文件: ${posixPath}`);
          seenLowerPaths.add(lowerKey);

          if (size > maxSingleEntryBytes) {
            throw new Error(`TAR 单文件超限: ${posixPath} (${size} B > ${maxSingleEntryBytes} B)`);
          }
          totalUncompressed += size;
          if (totalUncompressed > maxUncompressedBytes) {
            throw new Error(
              `TAR 解压总大小超限 (${totalUncompressed} B > ${maxUncompressedBytes} B)`,
            );
          }

          const destParent = path.dirname(destPath);
          mkdirSync(destParent, { recursive: true });
          const realParent = safeRealpath(destParent);
          if (realParent !== realExtractRoot && !realParent.startsWith(realExtractPrefix)) {
            throw new Error(`安全阻断：TAR 父目录越出目标目录: ${posixPath}`);
          }
          assertNoSymlinkEscapeInExtract(resolvedExtractRoot, realExtractPrefix, segments);

          const partPath = path.join(destParent, `.tar-entry-${randomUUID()}.part`);
          const ws = createWriteStream(partPath);
          const sanitizedMode = mode & ~0o7000;
          const entryObj = {
            kind: 'file',
            posixPath,
            destPath,
            partPath,
            size,
            execMode: (sanitizedMode & 0o111) !== 0,
            remainingData: size,
            remainingPad: padFor(size),
            ws,
            streamErr: null,
          };
          ws.on('error', (err) => {
            entryObj.streamErr = err;
          });
          active = entryObj;
          if (size === 0) {
            const f = active;
            active = null;
            await finishActive(f);
          }
          continue;
        }

        if (active.remainingData > 0) {
          const take = Math.min(active.remainingData, buffered.length);
          const slice = buffered.subarray(0, take);
          buffered = buffered.subarray(take);
          if (active.kind === 'meta') {
            active.chunks.push(Buffer.from(slice));
          } else if (active.kind === 'file') {
            if (active.streamErr) throw active.streamErr;
            if (!active.ws.write(slice)) {
              await new Promise((resolve, reject) => {
                const onDrain = () => {
                  active.ws.off('error', onErr);
                  resolve();
                };
                const onErr = (e) => {
                  active.ws.off('drain', onDrain);
                  reject(e);
                };
                active.ws.once('drain', onDrain);
                active.ws.once('error', onErr);
              });
            }
          }
          active.remainingData -= take;
        }

        if (active.remainingData === 0 && active.remainingPad > 0) {
          const skip = Math.min(active.remainingPad, buffered.length);
          buffered = buffered.subarray(skip);
          active.remainingPad -= skip;
        }

        if (active.remainingData === 0 && active.remainingPad === 0) {
          const finished = active;
          active = null;
          await finishActive(finished);
        }
      }
      if (ended && buffered.length > 0) {
        for (let i = 0; i < buffered.length; i += 1) {
          if (buffered[i] !== 0)
            throw new Error('tar-invalid-archive: TAR 结束标记后出现非零垃圾数据');
        }
        buffered = Buffer.alloc(0);
      }
    }

    await waitSourceExit();
    if (active || buffered.length > 0 || streamBytesSeen === 0) {
      throw new Error('TAR 归档截断或为空');
    }

    // 实体化同目录 SONAME 符号链接为常规文件（nlink === 1，零残留符号链接）
    let materializedSymlinks = 0;
    for (const sym of pendingSymlinks.values()) {
      const visited = new Set([sym.posixPath]);
      let cur = sym.targetPosix;
      let hops = 0;
      while (pendingSymlinks.has(cur)) {
        if (visited.has(cur))
          throw new Error(`安全阻断：TAR SONAME 符号链接存在环路: ${sym.posixPath}`);
        visited.add(cur);
        hops += 1;
        if (hops > MAX_TAR_SONAME_HOPS)
          throw new Error(`安全阻断：TAR SONAME 符号链接跳数超限: ${sym.posixPath}`);
        cur = pendingSymlinks.get(cur).targetPosix;
      }
      const target = extractedFiles.get(cur);
      if (!target) {
        throw new Error(
          `安全阻断：TAR SONAME 符号链接目标缺失或非常规文件: ${sym.posixPath} -> ${cur}`,
        );
      }
      totalUncompressed += target.size;
      if (target.size > maxSingleEntryBytes || totalUncompressed > maxUncompressedBytes) {
        throw new Error(`TAR 实体化 SONAME 软链后解压总大小超限: ${sym.posixPath}`);
      }
      const destPath = path.resolve(resolvedExtractRoot, ...sym.segments);
      if (!normPath(destPath).startsWith(realExtractPrefix)) {
        throw new Error(`安全阻断：TAR 实体化目标越出目录: ${sym.posixPath}`);
      }
      assertNoSymlinkEscapeInExtract(resolvedExtractRoot, realExtractPrefix, sym.segments);
      mkdirSync(path.dirname(destPath), { recursive: true });
      copyFileSync(target.destPath, destPath);
      if (process.platform !== 'win32' && target.execMode) {
        chmodSync(destPath, 0o755);
      }
      materializedSymlinks += 1;
      guard.tick(sym.posixPath, 1, target.size);
    }

    return {
      entryCount: extractedFiles.size + materializedSymlinks,
      totalUncompressed,
      materializedSymlinks,
      format,
    };
  } catch (err) {
    abortActive();
    cleanupSource();
    throw err;
  }
}

export async function extractVerifiedArchiveSafe(
  archivePath,
  extractDir,
  guard = { check() {}, tick() {} },
  options = {},
) {
  const format = detectArchiveFormat(archivePath);
  if (format === 'zip') {
    const res = extractVerifiedZipSafe(archivePath, extractDir, guard);
    return { ...res, materializedSymlinks: 0, format: 'zip' };
  }
  if (format === 'tar.gz' || format === 'tar.xz') {
    return extractVerifiedTarSafe(archivePath, extractDir, guard, { ...options, format });
  }
  throw new Error(`不支持的归档格式: ${archivePath}`);
}

// ── `localLlamaCatalogSchema` 生成与严格等价校验 ──────────────────────────────

export function collectHashedRuntimeFiles(rootDir, prefix = '', options = {}) {
  const allowMacDylibSymlinks = options?.platform === 'darwin';
  const entries = readdirSync(path.join(rootDir, prefix), { withFileTypes: true });
  const collected = [];
  for (const entry of entries) {
    const relative = prefix + entry.name;
    const full = path.join(rootDir, relative);
    if (entry.isSymbolicLink()) {
      if (allowMacDylibSymlinks) {
        const dylibLink = inspectMacDylibVersionSymlink(rootDir, relative);
        if (dylibLink.allowed) {
          collected.push({
            path: relative,
            bytes: dylibLink.targetStat.size,
            sha256: computeFileSha256Sync(dylibLink.realTarget),
          });
          continue;
        }
      }
      throw new Error(`runtime 目录不允许符号链接: ${relative}`);
    }
    if (entry.isDirectory()) {
      collected.push(...collectHashedRuntimeFiles(rootDir, `${relative}/`, options));
    } else if (entry.isFile()) {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) {
        throw new Error(`runtime 文件非常规或为空: ${relative}`);
      }
      collected.push({
        path: relative,
        bytes: st.size,
        sha256: computeFileSha256Sync(full),
      });
    } else {
      throw new Error(`runtime 目录存在非常规项: ${relative}`);
    }
  }
  return collected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function findRuntimeExecutable(files, executableName) {
  const targetLower = executableName.toLowerCase();
  const rootMatch = files.find((f) => f.path.toLowerCase() === targetLower);
  if (rootMatch) return rootMatch.path;
  const nestedMatch = files.find((f) => path.posix.basename(f.path).toLowerCase() === targetLower);
  return nestedMatch?.path ?? null;
}

function findRuntimeLicense(files) {
  const preferred = ['license', 'license.txt', 'license-llvm-openmp'];
  for (const candidate of preferred) {
    const found = files.find((f) => f.path.toLowerCase() === candidate);
    if (found) return found.path;
  }
  const byPrefix = files.find((f) =>
    path.posix.basename(f.path).toLowerCase().startsWith('license'),
  );
  return byPrefix?.path ?? null;
}

function isSafeRelativePosixPath(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/^[\\/]|[:\\\0]/.test(value) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

/**
 * 100% 等价校验 `apps/desktop/client/shell/main/model/localLlama/catalog.ts` 的 `localLlamaCatalogSchema`。
 */
export function validateLocalLlamaCatalogStrict(catalog) {
  const fail = (msg) => {
    throw new Error(`localLlamaCatalogSchema 校验失败: ${msg}`);
  };
  const expectExactKeys = (obj, expectedKeys, label) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail(`${label} 必须是对象`);
    const actual = Object.keys(obj).sort();
    const expected = [...expectedKeys].sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      fail(`${label} 字段集合不匹配: actual=${actual.join(',')} expected=${expected.join(',')}`);
    }
  };
  const expectPosInt = (v, label, max = Number.MAX_SAFE_INTEGER) => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0 || v > max) {
      fail(`${label} 必须是 1..${max} 正整数 (got ${v})`);
    }
  };

  expectExactKeys(
    catalog,
    [
      'version',
      'serverRevision',
      'buildId',
      'target',
      'executable',
      'runtimeFiles',
      'runtimeLicense',
      'model',
      'port',
      'contextSize',
      'threads',
      'gpuLayers',
    ],
    'catalog',
  );
  if (catalog.version !== 1) fail(`version 必须为 1`);
  if (catalog.serverRevision !== LLAMA_DECISION_SOURCE_REVISION) {
    fail(`serverRevision 必须为 ${LLAMA_DECISION_SOURCE_REVISION}`);
  }
  if (typeof catalog.buildId !== 'string' || catalog.buildId.length === 0) fail('buildId 不能为空');

  expectExactKeys(catalog.target, ['platform', 'arch', 'backend'], 'catalog.target');
  if (!['win32', 'linux', 'darwin'].includes(catalog.target.platform)) fail('platform 非法');
  if (!['x64', 'arm64'].includes(catalog.target.arch)) fail('arch 非法');
  if (!['cpu', 'cuda', 'metal', 'vulkan'].includes(catalog.target.backend)) fail('backend 非法');

  if (!isSafeRelativePosixPath(catalog.executable)) fail('executable 路径非法');
  if (!isSafeRelativePosixPath(catalog.runtimeLicense)) fail('runtimeLicense 路径非法');
  if (!Array.isArray(catalog.runtimeFiles) || catalog.runtimeFiles.length < 2) {
    fail('runtimeFiles 至少需要 2 个文件');
  }

  const checkFileRows = (rows, requiredPaths, label) => {
    const seen = new Set();
    for (const row of rows) {
      expectExactKeys(row, ['path', 'bytes', 'sha256'], `${label}[]`);
      if (!isSafeRelativePosixPath(row.path)) fail(`${label} 路径非法: ${row.path}`);
      expectPosInt(row.bytes, `${label}.bytes`);
      if (typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) {
        fail(`${label}.sha256 非法: ${row.path}`);
      }
      const lower = row.path.toLowerCase();
      if (seen.has(lower)) fail(`${label} 存在大小写重复路径: ${row.path}`);
      seen.add(lower);
    }
    for (const req of requiredPaths) {
      if (!rows.some((row) => row.path === req)) fail(`${label} 缺少必需文件: ${req}`);
    }
  };

  checkFileRows(catalog.runtimeFiles, [catalog.executable, catalog.runtimeLicense], 'runtimeFiles');

  const modelKeys = [
    'id',
    'revision',
    'gguf',
    'license',
    'files',
    'questionTypes',
    'maxChoices',
    'noBatching',
  ];
  if (catalog.model?.projector !== undefined) modelKeys.push('projector');
  if (catalog.model?.imageMimeTypes !== undefined) modelKeys.push('imageMimeTypes');
  expectExactKeys(catalog.model, modelKeys, 'catalog.model');

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(catalog.model.id)) fail('model.id 非法');
  if (typeof catalog.model.revision !== 'string' || catalog.model.revision.length === 0) {
    fail('model.revision 不能为空');
  }
  if (!isSafeRelativePosixPath(catalog.model.gguf) || !catalog.model.gguf.endsWith('.gguf')) {
    fail('model.gguf 非法');
  }
  if (!isSafeRelativePosixPath(catalog.model.license)) fail('model.license 非法');
  if (!Array.isArray(catalog.model.files) || catalog.model.files.length < 2) {
    fail('model.files 至少需要 2 个文件');
  }
  checkFileRows(
    catalog.model.files,
    [
      catalog.model.gguf,
      catalog.model.license,
      ...(catalog.model.projector ? [catalog.model.projector] : []),
    ],
    'model.files',
  );
  if (
    !Array.isArray(catalog.model.questionTypes) ||
    catalog.model.questionTypes.length < 1 ||
    new Set(catalog.model.questionTypes).size !== catalog.model.questionTypes.length ||
    catalog.model.questionTypes.some((q) => !['noul', 'choice', 'score'].includes(q))
  ) {
    fail('model.questionTypes 非法');
  }
  expectPosInt(catalog.model.maxChoices, 'model.maxChoices', 255);
  if (catalog.model.noBatching !== true) fail('model.noBatching 必须为 true');

  expectPosInt(catalog.port, 'port', 65535);
  expectPosInt(catalog.contextSize, 'contextSize');
  expectPosInt(catalog.threads, 'threads');
  if (
    typeof catalog.gpuLayers !== 'number' ||
    !Number.isSafeInteger(catalog.gpuLayers) ||
    catalog.gpuLayers < 0 ||
    catalog.gpuLayers > 999
  ) {
    fail('gpuLayers 必须在 0..999 之间');
  }
  if (
    (catalog.target.backend === 'cpu' && catalog.gpuLayers !== 0) ||
    (catalog.target.backend !== 'cpu' && catalog.gpuLayers === 0)
  ) {
    fail('backend 与 gpuLayers 不匹配');
  }
  return catalog;
}

function verifyCachedLlamaDirectory(llamaCacheDir, artifact) {
  const catalogPath = path.join(llamaCacheDir, 'catalog.json');
  const runtimeDir = path.join(llamaCacheDir, 'runtime');
  if (!existsSync(catalogPath) || !existsSync(runtimeDir)) {
    return null;
  }
  try {
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
    validateLocalLlamaCatalogStrict(catalog);
    if (
      catalog.buildId !== artifact.buildId ||
      catalog.target.platform !== artifact.target.platform ||
      catalog.target.arch !== artifact.target.arch ||
      catalog.executable !== artifact.executableName
    ) {
      return null;
    }
    const actualFiles = collectHashedRuntimeFiles(runtimeDir);
    if (actualFiles.length !== catalog.runtimeFiles.length) return null;
    for (let i = 0; i < actualFiles.length; i += 1) {
      const a = actualFiles[i];
      const b = catalog.runtimeFiles[i];
      if (a.path !== b.path || a.bytes !== b.bytes || a.sha256 !== b.sha256) {
        return null;
      }
    }
    return {
      catalog,
      catalogPath,
      runtimeDir,
      fileCount: actualFiles.length,
      totalBytes: actualFiles.reduce((sum, f) => sum + f.bytes, 0),
    };
  } catch {
    return null;
  }
}

function llamaCacheDirForArtifact(cacheRoot, artifact) {
  if (
    artifact.target.platform === 'win32' &&
    artifact.target.arch === 'x64' &&
    artifact.target.backend === 'cpu'
  ) {
    return path.join(cacheRoot, `llama-${artifact.tag}`);
  }
  return path.join(
    cacheRoot,
    `llama-${artifact.tag}-${artifact.target.platform}-${artifact.target.arch}-${artifact.target.backend}`,
  );
}

async function ensureLlamaCache(cacheRoot, artifact, guard) {
  const llamaCacheDir = llamaCacheDirForArtifact(cacheRoot, artifact);
  const archivePath = path.join(llamaCacheDir, artifact.assetName);
  mkdirSync(llamaCacheDir, { recursive: true });

  // 1. 若已解压且全部文件逐字节 SHA-256 与 catalog.json 一致，直接复用缓存
  const existing = verifyCachedLlamaDirectory(llamaCacheDir, artifact);
  if (existing) {
    log(
      `[cache] 命中已校验 llama.cpp ${artifact.tag} 缓存 (${existing.fileCount} files, ` +
        `${formatSize(existing.totalBytes)}) -> ${llamaCacheDir}`,
    );
    return { ...existing, cacheHit: true, zipPath: archivePath };
  }

  // 2. 校验或下载原始归档 (.zip / .tar.gz / .tar.xz)
  let archiveValid = false;
  if (existsSync(archivePath)) {
    const st = lstatSync(archivePath);
    if (st.isFile() && !st.isSymbolicLink() && st.size === artifact.expectedBytes) {
      const actualSha = await computeFileSha256Stream(archivePath);
      if (actualSha === artifact.expectedSha256) {
        archiveValid = true;
        log(`[cache] 复用已校验压缩包: ${archivePath} (sha256=${actualSha})`);
      } else {
        log(`[cache] 缓存压缩包 SHA-256 不一致，重新下载: ${archivePath}`);
        rmSync(archivePath, { force: true });
      }
    } else {
      rmSync(archivePath, { force: true });
    }
  }
  if (!archiveValid) {
    await downloadVerifiedArchive(artifact, archivePath, guard);
  }

  // 3. 安全解压至临时目录，生成并严格校验 catalog.json，原子切换
  const stagingDir = path.join(llamaCacheDir, `.extract-${randomUUID()}`);
  const extractRuntimeDir = path.join(stagingDir, 'runtime');
  const runtimeDir = path.join(llamaCacheDir, 'runtime');
  const catalogPath = path.join(llamaCacheDir, 'catalog.json');
  const catalogPart = path.join(llamaCacheDir, `.catalog-${randomUUID()}.json.part`);
  const backupDir = path.join(llamaCacheDir, `.runtime-backup-${randomUUID()}`);

  try {
    log(`[extract] 正在安全解压 ${artifact.assetName} ...`);
    const extracted = await extractVerifiedArchiveSafe(archivePath, extractRuntimeDir, guard, {
      materializeSameDirSonameSymlinks: true,
    });
    log(
      `[extract] 解压完成 (${extracted.format}): ${extracted.entryCount} files, ` +
        `${formatSize(extracted.totalUncompressed)}` +
        (extracted.materializedSymlinks > 0
          ? ` (实体化 SONAME 软链: ${extracted.materializedSymlinks})`
          : ''),
    );

    let runtimeFiles = collectHashedRuntimeFiles(extractRuntimeDir);
    const executable = findRuntimeExecutable(runtimeFiles, artifact.executableName);
    if (!executable) {
      throw new Error(`解压结果中缺少必需可执行文件: ${artifact.executableName}`);
    }
    if (process.platform !== 'win32' && artifact.target.platform !== 'win32') {
      chmodSync(path.join(extractRuntimeDir, ...executable.split('/')), 0o755);
      for (const file of runtimeFiles) {
        if (/\.(?:dylib|so(?:\.\d+)*)$/i.test(file.path)) {
          chmodSync(path.join(extractRuntimeDir, ...file.path.split('/')), 0o755);
        }
      }
    }

    let runtimeLicense = findRuntimeLicense(runtimeFiles);
    if (!runtimeLicense) {
      const licenseFile = path.join(extractRuntimeDir, 'LICENSE');
      writeFileSync(
        licenseFile,
        `llama.cpp (${artifact.buildId}) — MIT License (https://github.com/ggml-org/llama.cpp)\n`,
        'utf8',
      );
      runtimeFiles = collectHashedRuntimeFiles(extractRuntimeDir);
      runtimeLicense = 'LICENSE';
    }

    const placeholderSha = '0'.repeat(64);
    const catalog = validateLocalLlamaCatalogStrict({
      version: 1,
      serverRevision: LLAMA_DECISION_SOURCE_REVISION,
      buildId: artifact.buildId,
      target: {
        platform: artifact.target.platform,
        arch: artifact.target.arch,
        backend: artifact.target.backend,
      },
      executable,
      runtimeFiles,
      runtimeLicense,
      model: {
        id: H2O_PRESET.modelId,
        revision: H2O_PRESET.modelRevision,
        gguf: H2O_PRESET.ggufFilename,
        license: H2O_PRESET.licenseFilename,
        files: [
          {
            path: H2O_PRESET.ggufFilename,
            bytes: 64,
            sha256: placeholderSha,
          },
          {
            path: H2O_PRESET.licenseFilename,
            bytes: 1,
            sha256: placeholderSha,
          },
        ],
        questionTypes: [...H2O_PRESET.questionTypes],
        maxChoices: H2O_PRESET.maxChoices,
        noBatching: true,
      },
      port: H2O_PRESET.port,
      contextSize: H2O_PRESET.contextSize,
      threads: H2O_PRESET.defaultThreads,
      gpuLayers: artifact.target.backend === 'cpu' ? 0 : 99,
    });

    writeFileSync(catalogPart, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');

    let movedPrev = false;
    if (existsSync(runtimeDir)) {
      renameSync(runtimeDir, backupDir);
      movedPrev = true;
    }
    try {
      renameSync(extractRuntimeDir, runtimeDir);
      renameSync(catalogPart, catalogPath);
    } catch (swapErr) {
      rmSync(catalogPart, { force: true });
      if (movedPrev) {
        if (existsSync(runtimeDir)) rmSync(runtimeDir, { recursive: true, force: true });
        if (existsSync(backupDir)) renameSync(backupDir, runtimeDir);
      }
      throw swapErr;
    }
    if (movedPrev) {
      rmSync(backupDir, { recursive: true, force: true });
    }

    const totalBytes = runtimeFiles.reduce((sum, f) => sum + f.bytes, 0);
    log(
      `[catalog] 已生成并严格校验 ${catalogPath} (executable=${executable}, ` +
        `runtimeLicense=${runtimeLicense}, runtimeFiles=${runtimeFiles.length}, ${formatSize(totalBytes)})`,
    );
    return {
      catalog,
      catalogPath,
      runtimeDir,
      fileCount: runtimeFiles.length,
      totalBytes,
      cacheHit: false,
      zipPath: archivePath,
    };
  } finally {
    rmSync(catalogPart, { force: true });
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

// ── Embedding 盘点 ────────────────────────────────────────────────────────────

function inventoryEmbeddingSource(sourceRoot, mode, guard, { skipMineru = false } = {}) {
  const specs = MODE_EMBEDDING_SPECS[mode].filter(
    (spec) => !(skipMineru && spec.relPath === 'local-embedding/mineru'),
  );
  const entries = [];
  for (const spec of specs) {
    const full = path.join(sourceRoot, ...spec.relPath.split('/'));
    const item = {
      relPath: spec.relPath,
      kind: spec.kind,
      required: spec.required,
      exists: false,
      files: 0,
      dirs: 0,
      symlinksSkipped: 0,
      totalBytes: 0,
    };
    if (existsSync(full) && lstatSync(full).isDirectory()) {
      item.exists = true;
      const scanned = scanDirFast(full, guard);
      item.files = scanned.files;
      item.dirs = scanned.dirs;
      item.symlinksSkipped = scanned.symlinksSkipped;
      item.totalBytes = scanned.totalBytes;
    }
    entries.push(item);
  }

  const excluded = [];
  for (const rel of EXCLUDED_SOURCE_SUBDIRS) {
    const full = path.join(sourceRoot, ...rel.split('/'));
    if (existsSync(full) && lstatSync(full).isDirectory()) {
      const scanned = scanDirFast(full, guard);
      excluded.push({ relPath: rel, ...scanned });
    }
  }
  return { entries, excluded };
}

function researchEngineExecutableName(platform) {
  return platform === 'win32' ? 'closure-research-engine.exe' : 'closure-research-engine';
}

function inventoryResearchEngineSource(researchEngineDir, platform, guard) {
  const executableName = researchEngineExecutableName(platform);
  const item = {
    dir: researchEngineDir,
    executableName,
    exists: false,
    executablePresent: false,
    files: 0,
    dirs: 0,
    symlinksSkipped: 0,
    totalBytes: 0,
  };
  if (
    researchEngineDir &&
    existsSync(researchEngineDir) &&
    lstatSync(researchEngineDir).isDirectory()
  ) {
    item.exists = true;
    const exePath = path.join(researchEngineDir, executableName);
    item.executablePresent = existsSync(exePath) && lstatSync(exePath).isFile();
    const scanned = scanDirFast(researchEngineDir, guard);
    item.files = scanned.files;
    item.dirs = scanned.dirs;
    item.symlinksSkipped = scanned.symlinksSkipped;
    item.totalBytes = scanned.totalBytes;
  }
  return item;
}

export function resolveLlamaTargetSpec(platform, arch, backend = null) {
  let key = null;
  if (platform === 'win32' && arch === 'x64' && (!backend || backend === 'cpu')) {
    key = 'win32-x64-cpu';
  } else if (platform === 'linux' && arch === 'x64') {
    if (backend === 'vulkan') key = 'linux-x64-vulkan';
    else if (!backend || backend === 'cpu') key = 'linux-x64-cpu';
  } else if (platform === 'linux' && arch === 'arm64' && (!backend || backend === 'cpu')) {
    key = 'linux-arm64-cpu';
  } else if (platform === 'darwin' && arch === 'arm64' && (!backend || backend === 'metal')) {
    key = 'darwin-arm64-metal';
  } else if (platform === 'darwin' && arch === 'x64' && (!backend || backend === 'cpu')) {
    key = 'darwin-x64-cpu';
  }
  const spec = key ? OFFICIAL_LLAMA_RUNTIME_MATRIX[key] : null;
  if (!spec) {
    return {
      platform,
      arch,
      backend,
      verifiedRemote: false,
      artifact: null,
    };
  }
  return {
    platform,
    arch,
    backend: spec.target.backend,
    verifiedRemote: Boolean(spec.checksumCalibrated && spec.expectedSha256 && spec.expectedBytes),
    artifact: spec,
  };
}

export function findPreStagedLocalLlama(sourceRoot, platform, arch, diagnosticsOut = null) {
  if (!sourceRoot || !existsSync(sourceRoot)) return null;
  const targetDirName = `${platform}-${arch}`;
  const candidates = [
    path.join(sourceRoot, 'local-llama', targetDirName),
    path.join(sourceRoot, 'local-llama'),
  ];
  const diagnostics = Array.isArray(diagnosticsOut) ? diagnosticsOut : [];
  for (const baseDir of candidates) {
    const catalogPath = path.join(baseDir, 'catalog.json');
    const nestedRuntime = path.join(baseDir, 'runtime', targetDirName);
    const flatRuntime = path.join(baseDir, 'runtime');
    const runtimeDir = existsSync(nestedRuntime) ? nestedRuntime : flatRuntime;
    if (!existsSync(catalogPath) || !existsSync(runtimeDir)) continue;
    try {
      const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
      validateLocalLlamaCatalogStrict(catalog);
      if (catalog.target.platform !== platform || catalog.target.arch !== arch) {
        diagnostics.push(
          `${baseDir}: target 不匹配 (catalog=${catalog.target.platform}-${catalog.target.arch}, expected=${platform}-${arch})`,
        );
        continue;
      }
      const actualFiles = collectHashedRuntimeFiles(runtimeDir, '', { platform });
      const expectedFiles = [...catalog.runtimeFiles].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );
      if (actualFiles.length !== expectedFiles.length) {
        diagnostics.push(
          `${baseDir}: runtimeFiles 数量不一致 (actual=${actualFiles.length}, catalog=${expectedFiles.length})`,
        );
        continue;
      }
      let mismatchReason = null;
      for (let i = 0; i < actualFiles.length; i += 1) {
        const a = actualFiles[i];
        const b = expectedFiles[i];
        if (a.path !== b.path || a.bytes !== b.bytes || a.sha256 !== b.sha256) {
          mismatchReason = `${baseDir}: runtime 文件校验不一致 (actual=${a.path}:${a.bytes}, expected=${b.path}:${b.bytes})`;
          break;
        }
      }
      if (mismatchReason) {
        diagnostics.push(mismatchReason);
        continue;
      }
      return {
        catalog,
        catalogPath,
        runtimeDir,
        fileCount: actualFiles.length,
        totalBytes: actualFiles.reduce((sum, f) => sum + f.bytes, 0),
        fromSourceRoot: true,
      };
    } catch (err) {
      diagnostics.push(`${baseDir}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
  }
  if (!diagnosticsOut && diagnostics.length > 0) {
    for (const reason of diagnostics) {
      logErr(`[WARN] 本地预置 local-llama 校验未通过: ${reason}`);
    }
  }
  return null;
}

function formatUncalibratedRemoteLlamaMessage(platform, arch) {
  return (
    `[ERROR] ${platform}-${arch} 官方 llama.cpp 远程归档尚未完成真实 SHA-256 校准（严禁编造校验值）。\n` +
    `  请通过 --source-root <dir>（或 --source <dir>）提供本地预置并已校验的 ` +
    `local-llama/${platform}-${arch}（或 local-llama）目录，或等待官方完成真实 SHA-256 校准后再启用远程下载。`
  );
}

// ── 主流程命令实现 ────────────────────────────────────────────────────────────

async function doDryRun(opts) {
  const guard = new HeartbeatGuard(opts.timeoutSec, 'dry-run');
  const targetSpec = resolveLlamaTargetSpec(opts.platform, opts.arch, opts.backend);
  const llamaCacheDir = targetSpec.artifact
    ? llamaCacheDirForArtifact(opts.cacheDir, targetSpec.artifact)
    : path.join(opts.cacheDir, `llama-${opts.platform}-${opts.arch}`);
  const cachedLlama = targetSpec.verifiedRemote
    ? verifyCachedLlamaDirectory(llamaCacheDir, targetSpec.artifact)
    : findPreStagedLocalLlama(opts.source, opts.platform, opts.arch);

  if (!targetSpec.verifiedRemote && !cachedLlama) {
    logErr(formatUncalibratedRemoteLlamaMessage(opts.platform, opts.arch));
    return 2;
  }

  let embInv = { entries: [], excluded: [] };
  if (!opts.skipEmbedding) {
    if (!existsSync(opts.source)) {
      logErr(
        `[ERROR] local-embedding 源目录不存在: ${opts.source}\n` +
          `  请通过以下任一方式提供本机 local-embedding 资源，或显式跳过：\n` +
          `  1. 传入参数: --source <path-to-resources>\n` +
          `  2. 设置环境变量: CLOSURE_LOCAL_EMBEDDING_SOURCE=<path-to-resources>\n` +
          `  3. 放置至标准缓存目录: ${DEFAULT_EMBEDDING_CACHE_SOURCE}\n` +
          `  4. 仅暂存 llama.cpp 运行时: 添加 --skip-embedding`,
      );
      return 2;
    }
    embInv = inventoryEmbeddingSource(opts.source, opts.mode, guard, {
      skipMineru: opts.skipMineru,
    });
  }

  const embFiles = embInv.entries.reduce((s, e) => s + (e.exists ? e.files : 0), 0);
  const embBytes = embInv.entries.reduce((s, e) => s + (e.exists ? e.totalBytes : 0), 0);
  const missingReq = embInv.entries.filter((e) => e.required && !e.exists).map((e) => e.relPath);
  const researchEngineInv = opts.skipResearchEngine
    ? null
    : inventoryResearchEngineSource(opts.researchEngineDir, opts.platform, guard);
  const reFiles = researchEngineInv?.executablePresent ? researchEngineInv.files : 0;
  const reBytes = researchEngineInv?.executablePresent ? researchEngineInv.totalBytes : 0;
  const hardlinkOk = existsSync(opts.source) && sameVolume(opts.source, opts.dest);
  const existingDest = MANAGED_TOP_DIRS.filter((d) => existsSync(path.join(opts.dest, d)));

  log(
    `\n=== prepare-local-runtimes [DRY-RUN | mode=${opts.mode} | target=${opts.platform}-${opts.arch}] ===`,
  );
  log(
    `Cache  : ${llamaCacheDir} (${cachedLlama ? `READY: ${cachedLlama.fileCount} files, ${formatSize(cachedLlama.totalBytes)}` : 'NOT CACHED — will fetch official b12676 zip (~24.05 MiB)'})`,
  );
  log(`Source : ${opts.source}`);
  log(
    `ResEng : ${opts.skipResearchEngine ? 'SKIPPED (--skip-research-engine)' : `${opts.researchEngineDir} (${researchEngineInv?.executablePresent ? `READY: ${researchEngineInv.files} files, ${formatSize(researchEngineInv.totalBytes)}` : 'NOT CACHED'})`}`,
  );
  log(`Dest   : ${opts.dest}`);
  log(
    `SameVol: ${hardlinkOk ? 'YES (local-embedding / research-engine 使用 NTFS hardlink；local-llama 使用独立复制保 nlink=1)' : 'NO (回退复制)'}`,
  );
  log('-'.repeat(92));
  for (const e of embInv.entries) {
    const status = e.exists ? 'OK' : e.required ? 'MISSING' : 'ABSENT';
    const sz = e.exists ? `${(e.totalBytes / 1024 ** 2).toFixed(2)} MiB` : '-';
    log(
      `${e.relPath.padEnd(42)} ${(e.required ? 'YES' : 'opt').padEnd(4)} ${status.padEnd(8)} ${String(e.files).padStart(8)} files  ${sz.padStart(14)}`,
    );
  }
  if (researchEngineInv) {
    const reStatus = researchEngineInv.executablePresent ? 'OK' : 'ABSENT';
    const reSz = researchEngineInv.executablePresent
      ? `${(researchEngineInv.totalBytes / 1024 ** 2).toFixed(2)} MiB`
      : '-';
    log(
      `${'research-engine'.padEnd(42)} ${'opt'.padEnd(4)} ${reStatus.padEnd(8)} ${String(reFiles).padStart(8)} files  ${reSz.padStart(14)}`,
    );
  }
  log('-'.repeat(92));
  log(`Embedding Total : ${embFiles.toLocaleString('en-US')} files, ${formatSize(embBytes)}`);
  if (researchEngineInv?.executablePresent) {
    log(`Research Engine : ${reFiles.toLocaleString('en-US')} files, ${formatSize(reBytes)}`);
  }
  if (cachedLlama) {
    log(`Llama Total     : ${cachedLlama.fileCount} files, ${formatSize(cachedLlama.totalBytes)}`);
    log(
      `Combined Total  : ${(embFiles + cachedLlama.fileCount + reFiles).toLocaleString('en-US')} files, ${formatSize(embBytes + cachedLlama.totalBytes + reBytes)}`,
    );
  }
  log(`Dest Existing   : ${existingDest.length > 0 ? existingDest.join(', ') : 'CLEAN'}`);
  if (missingReq.length > 0) {
    logErr(`[ERROR] 源目录缺少必需子树: ${missingReq.join(', ')}`);
    return 1;
  }

  if (opts.jsonOut) {
    mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
    writeFileSync(
      opts.jsonOut,
      `${JSON.stringify({ mode: opts.mode, target: { platform: opts.platform, arch: opts.arch }, cacheReady: Boolean(cachedLlama), embedding: embInv, researchEngine: researchEngineInv, existingDest }, null, 2)}\n`,
      'utf8',
    );
  }
  return 0;
}

async function doEnsureCache(opts) {
  const guard = new HeartbeatGuard(opts.timeoutSec, 'ensure-cache');
  const targetSpec = resolveLlamaTargetSpec(opts.platform, opts.arch, opts.backend);
  if (!targetSpec.verifiedRemote || !targetSpec.artifact) {
    logErr(formatUncalibratedRemoteLlamaMessage(opts.platform, opts.arch));
    return 2;
  }
  const res = await ensureLlamaCache(opts.cacheDir, targetSpec.artifact, guard);
  log(
    `\n[OK] llama.cpp ${targetSpec.artifact.tag} 缓存就绪 (${res.cacheHit ? 'HIT' : 'FRESH'}): ` +
      `${res.fileCount} files, ${formatSize(res.totalBytes)}`,
  );
  return 0;
}

async function doStage(opts) {
  const guard = new HeartbeatGuard(opts.timeoutSec, `stage-${opts.mode}`);
  mkdirSync(opts.dest, { recursive: true });
  assertPathsDisjoint(opts.cacheDir, 'cacheDir', opts.dest, 'dest');
  if (!opts.skipEmbedding) {
    if (!existsSync(opts.source)) {
      logErr(
        `[ERROR] local-embedding 源目录不存在: ${opts.source}\n` +
          `  请通过 --source <dir>、环境变量 CLOSURE_LOCAL_EMBEDDING_SOURCE、` +
          `本机标准缓存 ${DEFAULT_EMBEDDING_CACHE_SOURCE} 提供资源，或显式传入 --skip-embedding。`,
      );
      return 2;
    }
    assertPathsDisjoint(opts.source, 'source', opts.dest, 'dest');
  }
  if (!opts.skipResearchEngine && opts.researchEngineDir && existsSync(opts.researchEngineDir)) {
    assertPathsDisjoint(opts.researchEngineDir, 'researchEngineDir', opts.dest, 'dest');
  }

  const existingDest = MANAGED_TOP_DIRS.filter((d) => existsSync(path.join(opts.dest, d)));
  if (existingDest.length > 0 && !opts.force) {
    logErr(
      `[ERROR] 目标目录已存在 ${existingDest.join(', ')}。请先运行 --unstage，或显式传 --force 覆盖。`,
    );
    return 3;
  }

  // 1. 准备并校验 llama-server 缓存（已校准远端走官方下载校验，未校准远端须走本地 --source-root 预置）
  const targetSpec = resolveLlamaTargetSpec(opts.platform, opts.arch, opts.backend);
  let llama;
  if (targetSpec.verifiedRemote && targetSpec.artifact) {
    llama = await ensureLlamaCache(opts.cacheDir, targetSpec.artifact, guard);
  } else {
    if (existsSync(opts.source)) {
      assertPathsDisjoint(opts.source, 'source', opts.dest, 'dest');
    }
    llama = findPreStagedLocalLlama(opts.source, opts.platform, opts.arch);
    if (!llama) {
      logErr(formatUncalibratedRemoteLlamaMessage(opts.platform, opts.arch));
      return 2;
    }
    log(
      `[stage] 使用本地预置 ${opts.platform}-${opts.arch} local-llama ` +
        `(${llama.fileCount} files, ${formatSize(llama.totalBytes)}) <- ${llama.runtimeDir}`,
    );
  }

  // 2. 盘点源目录基线（用于 --unstage 复核源目录 0 字节改动）
  let embInv = { entries: [], excluded: [] };
  if (!opts.skipEmbedding) {
    embInv = inventoryEmbeddingSource(opts.source, opts.mode, guard, {
      skipMineru: opts.skipMineru,
    });
    const missingReq = embInv.entries.filter((e) => e.required && !e.exists).map((e) => e.relPath);
    if (missingReq.length > 0) {
      logErr(`[ERROR] 源目录缺少 mode=${opts.mode} 必需子树: ${missingReq.join(', ')}`);
      return 1;
    }
  }

  // 2b. 盘点统一研究引擎 Sidecar 缓存源（Lite 与 Full 均纳入；未显式指定且本机未编时告警跳过以兼容冷 CI runner）
  let researchEngineInv = null;
  if (!opts.skipResearchEngine) {
    researchEngineInv = inventoryResearchEngineSource(opts.researchEngineDir, opts.platform, guard);
    const explicitlyConfigured = Boolean(
      opts.researchEngineExplicit || process.env.CLOSURE_RESEARCH_ENGINE_DIR,
    );
    if (!researchEngineInv.executablePresent) {
      if (explicitlyConfigured) {
        logErr(
          `[ERROR] research-engine 源目录缺失或不含可执行文件 (${researchEngineInv.executableName}): ${opts.researchEngineDir}\n` +
            `  请先运行 python -u scripts/research-engine/build-research-engine.py 构建，或传入 --skip-research-engine。`,
        );
        return 2;
      }
      log(
        `[WARN] research-engine 缓存源未就绪，跳过暂存: ${opts.researchEngineDir} ` +
          `（需要 ${researchEngineInv.executableName}）`,
      );
      researchEngineInv = null;
    }
  }

  if (existingDest.length > 0 && opts.force) {
    for (const top of existingDest) {
      const target = path.join(opts.dest, top);
      if (
        existsSync(path.join(opts.source, top)) &&
        safeRealpath(target) === safeRealpath(path.join(opts.source, top))
      ) {
        throw new Error(`安全阻断：目标与源指向同一路径: ${target}`);
      }
      removeTreeSafely(target, guard);
    }
  }

  const t0 = Date.now();
  const stagedTopDirs = new Set();

  // 3. 暂存 local-llama（使用独立复制而非硬链，确保 nlink === 1 以满足 localLlama/resources.ts witness 约束）
  const dstLlamaRoot = path.join(opts.dest, 'local-llama');
  const dstLlamaRuntime =
    opts.platform === 'darwin'
      ? path.join(dstLlamaRoot, 'runtime', `${opts.platform}-${opts.arch}`)
      : path.join(dstLlamaRoot, 'runtime');
  const dstLlamaCatalog = path.join(dstLlamaRoot, 'catalog.json');
  mkdirSync(dstLlamaRoot, { recursive: true });
  copyFileSync(llama.catalogPath, dstLlamaCatalog);
  const llamaStageStats = stageDirectory(llama.runtimeDir, dstLlamaRuntime, false, guard, {
    allowMacDylibSymlinks: opts.platform === 'darwin',
  });
  stagedTopDirs.add('local-llama');

  // 4. 暂存 local-embedding（同盘优先 NTFS 硬链，跨卷回退 copyFileSync）
  const preferHardlink =
    !opts.forceCopy && !opts.skipEmbedding && sameVolume(opts.source, opts.dest);
  const stagedSubtrees = [];
  let totalHardlinked = 0;
  let totalCopied = llamaStageStats.copied + 1; // +1 for catalog.json

  for (const e of embInv.entries) {
    if (!e.exists) {
      stagedSubtrees.push({
        relPath: e.relPath,
        exists: false,
        files: 0,
        bytes: 0,
        hardlinked: 0,
        copied: 0,
      });
      continue;
    }
    const srcSub = path.join(opts.source, ...e.relPath.split('/'));
    const dstSub = path.join(opts.dest, ...e.relPath.split('/'));
    const st = stageDirectory(srcSub, dstSub, preferHardlink, guard);
    totalHardlinked += st.hardlinked;
    totalCopied += st.copied;
    stagedTopDirs.add('local-embedding');
    stagedSubtrees.push({
      relPath: e.relPath,
      exists: true,
      files: st.files,
      dirs: st.dirs,
      bytes: st.totalBytes,
      hardlinked: st.hardlinked,
      copied: st.copied,
    });
  }

  if (opts.skipMineru) {
    const staleMineru = path.join(opts.dest, 'local-embedding', 'mineru');
    if (existsSync(staleMineru)) {
      removeTreeSafely(staleMineru, guard);
    }
  }

  // 5. 暂存 research-engine（Lite 与 Full 均纳入；同盘优先硬链，跨卷回退复制）
  let stagedResearchEngine = null;
  if (researchEngineInv?.executablePresent) {
    const dstResearchEngine = path.join(opts.dest, 'research-engine');
    const rePreferHardlink = !opts.forceCopy && sameVolume(opts.researchEngineDir, opts.dest);
    const reStats = stageDirectory(
      opts.researchEngineDir,
      dstResearchEngine,
      rePreferHardlink,
      guard,
      {
        allowMacDylibSymlinks: opts.platform === 'darwin',
      },
    );
    totalHardlinked += reStats.hardlinked;
    totalCopied += reStats.copied;
    stagedTopDirs.add('research-engine');
    stagedResearchEngine = {
      sourceDir: opts.researchEngineDir,
      executable: researchEngineInv.executableName,
      files: reStats.files,
      dirs: reStats.dirs,
      bytes: reStats.totalBytes,
      hardlinked: reStats.hardlinked,
      copied: reStats.copied,
    };
  }

  const elapsedSec = (Date.now() - t0) / 1000;
  const sourceBaseline = {
    mode: opts.mode,
    skipMineru: Boolean(opts.skipMineru),
    sourceRoot: opts.source,
    totalFiles: embInv.entries.reduce((s, e) => s + (e.exists ? e.files : 0), 0),
    totalBytes: embInv.entries.reduce((s, e) => s + (e.exists ? e.totalBytes : 0), 0),
  };
  const researchEngineBaseline = researchEngineInv?.executablePresent
    ? {
        sourceDir: opts.researchEngineDir,
        platform: opts.platform,
        totalFiles: researchEngineInv.files,
        totalBytes: researchEngineInv.totalBytes,
      }
    : null;

  const summary = {
    action: 'stage',
    mode: opts.mode,
    createdAt: new Date().toISOString(),
    cacheDir: opts.cacheDir,
    source: opts.source,
    researchEngineDir: opts.researchEngineDir,
    dest: opts.dest,
    stagedTopDirs: [...stagedTopDirs].sort(),
    elapsedSec: Number(elapsedSec.toFixed(3)),
    totalHardlinked,
    totalCopied,
    llama: {
      buildId: llama.catalog.buildId,
      serverRevision: llama.catalog.serverRevision,
      executable: llama.catalog.executable,
      runtimeLicense: llama.catalog.runtimeLicense,
      archiveBytes: targetSpec.artifact?.expectedBytes ?? null,
      archiveSha256: targetSpec.artifact?.expectedSha256 ?? null,
      files: llamaStageStats.files + 1,
      bytes: llamaStageStats.totalBytes + lstatSync(dstLlamaCatalog).size,
    },
    embedding: stagedSubtrees,
    researchEngine: stagedResearchEngine,
    sourceBaseline,
    researchEngineBaseline,
  };

  const rpath = opts.receipt || receiptPathFor(opts.dest);
  mkdirSync(path.dirname(rpath), { recursive: true });
  writeFileSync(rpath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  log(`\n=== prepare-local-runtimes [STAGE | mode=${opts.mode}] ===`);
  log(
    `llama-server    : ${summary.llama.buildId} (${summary.llama.files} files, ${formatSize(summary.llama.bytes)}, copied nlink=1)`,
  );
  if (stagedResearchEngine) {
    log(
      `research-engine : ${stagedResearchEngine.executable.padEnd(38)} ${String(stagedResearchEngine.files).padStart(7)} files  ` +
        `${(stagedResearchEngine.bytes / 1024 ** 2).toFixed(2).padStart(9)} MiB  (hardlink=${stagedResearchEngine.hardlinked}, copy=${stagedResearchEngine.copied})`,
    );
  } else {
    log(`research-engine : SKIPPED / ABSENT`);
  }
  for (const s of stagedSubtrees) {
    if (s.exists) {
      log(
        `embedding       : ${s.relPath.padEnd(38)} ${String(s.files).padStart(7)} files  ` +
          `${(s.bytes / 1024 ** 2).toFixed(2).padStart(9)} MiB  (hardlink=${s.hardlinked}, copy=${s.copied})`,
      );
    } else {
      log(`embedding       : ${s.relPath.padEnd(38)} ABSENT (optional)`);
    }
  }
  log(
    `Elapsed         : ${elapsedSec.toFixed(2)}s (hardlinked=${totalHardlinked.toLocaleString('en-US')}, copied=${totalCopied.toLocaleString('en-US')})`,
  );
  log(`Receipt         : ${rpath}`);

  if (opts.jsonOut) {
    mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
    writeFileSync(opts.jsonOut, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  return 0;
}

async function doUnstage(opts) {
  const guard = new HeartbeatGuard(opts.timeoutSec, 'unstage');
  if (!existsSync(opts.dest)) {
    log(`[INFO] 目标目录不存在，无需清理: ${opts.dest}`);
    return 0;
  }
  if (existsSync(opts.source)) {
    assertPathsDisjoint(opts.source, 'source', opts.dest, 'dest');
  }
  if (existsSync(opts.cacheDir)) {
    assertPathsDisjoint(opts.cacheDir, 'cacheDir', opts.dest, 'dest');
  }
  if (opts.researchEngineDir && existsSync(opts.researchEngineDir)) {
    assertPathsDisjoint(opts.researchEngineDir, 'researchEngineDir', opts.dest, 'dest');
  }

  const rpath = opts.receipt || receiptPathFor(opts.dest);
  let receipt = null;
  if (existsSync(rpath)) {
    try {
      receipt = JSON.parse(readFileSync(rpath, 'utf8'));
    } catch {
      receipt = null;
    }
  }

  const candidateTops = Array.isArray(receipt?.stagedTopDirs)
    ? receipt.stagedTopDirs
    : MANAGED_TOP_DIRS;
  const safeTargets = candidateTops.filter((d) => MANAGED_TOP_DIRS.includes(d));

  const removedDirs = [];
  let totalRemovedFiles = 0;

  for (const top of safeTargets) {
    const target = path.join(opts.dest, top);
    if (!existsSync(target)) continue;
    const srcTop = top === 'research-engine' ? opts.researchEngineDir : path.join(opts.source, top);
    if (srcTop && existsSync(srcTop) && safeRealpath(target) === safeRealpath(srcTop)) {
      throw new Error(`安全阻断：目标 ${target} 与源 ${srcTop} 指向同一真实路径`);
    }
    const res = removeTreeSafely(target, guard);
    totalRemovedFiles += res.removedFiles;
    removedDirs.push(top);
  }

  if (existsSync(rpath)) {
    rmSync(rpath, { force: true });
  }

  log(`\n=== prepare-local-runtimes [UNSTAGE] ===`);
  log(`Removed TopDirs : ${removedDirs.length > 0 ? removedDirs.join(', ') : 'NONE (目标已干净)'}`);
  log(`Removed Files   : ${totalRemovedFiles.toLocaleString('en-US')}`);

  // 复核源目录基线毫发无伤
  const verifyMode = receipt?.sourceBaseline?.mode || opts.mode;
  const verifySkipMineru = Boolean(receipt?.sourceBaseline?.skipMineru ?? opts.skipMineru);
  const verifySource = receipt?.sourceBaseline?.sourceRoot || opts.source;
  if (!opts.skipEmbedding && existsSync(verifySource)) {
    const invAfter = inventoryEmbeddingSource(verifySource, verifyMode, guard, {
      skipMineru: verifySkipMineru,
    });
    const filesAfter = invAfter.entries.reduce((s, e) => s + (e.exists ? e.files : 0), 0);
    const bytesAfter = invAfter.entries.reduce((s, e) => s + (e.exists ? e.totalBytes : 0), 0);
    log(`Source Verified : ${filesAfter.toLocaleString('en-US')} files, ${formatSize(bytesAfter)}`);
    if (receipt?.sourceBaseline) {
      const base = receipt.sourceBaseline;
      if (filesAfter !== base.totalFiles || bytesAfter !== base.totalBytes) {
        logErr(
          `[ERROR] 源目录基线校验不一致！before=(${base.totalFiles}, ${base.totalBytes}) ` +
            `after=(${filesAfter}, ${bytesAfter})`,
        );
        return 4;
      }
      log('[OK] 源目录基线 100% 匹配（源目录 0 字节改动）');
    }
  }
  if (!opts.skipResearchEngine && receipt?.researchEngineBaseline) {
    const reBase = receipt.researchEngineBaseline;
    const reVerifyDir = reBase.sourceDir || opts.researchEngineDir;
    if (reVerifyDir && existsSync(reVerifyDir)) {
      const reAfter = inventoryResearchEngineSource(
        reVerifyDir,
        reBase.platform || opts.platform,
        guard,
      );
      log(
        `ResEng Verified : ${reAfter.files.toLocaleString('en-US')} files, ${formatSize(reAfter.totalBytes)}`,
      );
      if (reAfter.files !== reBase.totalFiles || reAfter.totalBytes !== reBase.totalBytes) {
        logErr(
          `[ERROR] research-engine 源目录基线校验不一致！before=(${reBase.totalFiles}, ${reBase.totalBytes}) ` +
            `after=(${reAfter.files}, ${reAfter.totalBytes})`,
        );
        return 4;
      }
      log('[OK] research-engine 源目录基线 100% 匹配（0 字节改动）');
    }
  }
  return 0;
}

// ── CLI 参数解析 ──────────────────────────────────────────────────────────────

function printHelp() {
  log(`用法: node scripts/prepare-local-runtimes.mjs <action> [options]

Actions (必选其一):
  --ensure-cache       拉取/校验/解压官方 llama-server b12676 到仓库外缓存目录
  --dry-run            只读盘点缓存与源目录体积，不写入目标目录
  --stage              按 --mode 暂存本地推理运行时到 apps/desktop/client/shell/resources/
  --unstage            安全清理暂存的 local-llama 与 local-embedding 并复核源目录 0 改动

Options:
  --mode <lite|full>   暂存档位：lite (默认，仅运行时) | full (运行时 + 大模型权重)
  --platform <os>      目标平台：win32 (默认) | darwin | linux
  --arch <arch>        目标架构：x64 (默认) | arm64
  --backend <kind>     可选计算后端：cpu | vulkan | metal（默认按平台自动选择）
  --cache-dir <dir>    仓库外缓存目录 (默认: ${DEFAULT_CACHE_ROOT})
  --source <dir>              本地运行时源目录，别名 --source-root (默认: ${DEFAULT_SOURCE_ROOT})
  --research-engine-dir <dir> 统一研究引擎 Sidecar 源目录 (默认: ${DEFAULT_RESEARCH_ENGINE_DIR})
  --dest <dir>                目标 shell/resources 目录 (默认: ${DEFAULT_DEST_ROOT})
  --force                     --stage 时覆盖已有暂存目录
  --force-copy                强制复制而非 NTFS 硬链
  --skip-embedding            仅暂存 local-llama/research-engine（无本地 embedding 源目录时）
  --skip-mineru               Full 模式下跳过 local-embedding/mineru（云端纯上游构建）
  --skip-research-engine      跳过 research-engine 暂存
  --receipt <path>     自定义暂存回执 JSON 路径
  --json-out <path>    额外输出结构化 JSON 报表
  --timeout <sec>      耗时熔断秒数 (默认 --dry-run=120s，其余=600s)
  --help, -h           显示帮助`);
}

export function parseCli(argv) {
  const opts = {
    action: null,
    mode: 'lite',
    platform: 'win32',
    arch: 'x64',
    backend: null,
    cacheDir: DEFAULT_CACHE_ROOT,
    source: DEFAULT_SOURCE_ROOT,
    researchEngineDir: DEFAULT_RESEARCH_ENGINE_DIR,
    researchEngineExplicit: false,
    dest: DEFAULT_DEST_ROOT,
    force: false,
    forceCopy: false,
    skipEmbedding: false,
    skipMineru: false,
    skipResearchEngine: false,
    receipt: null,
    jsonOut: null,
    timeoutSec: null,
  };

  const setAction = (name) => {
    if (opts.action && opts.action !== name) {
      throw new Error(`参数冲突：不能同时指定 --${opts.action} 与 --${name}`);
    }
    opts.action = name;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`参数缺少值: ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--help':
      case '-h':
        printHelp();
        process.exit(0);
      case '--ensure-cache':
      case '--prepare':
        setAction('ensure-cache');
        break;
      case '--dry-run':
        setAction('dry-run');
        break;
      case '--stage':
        setAction('stage');
        break;
      case '--unstage':
        setAction('unstage');
        break;
      case '--mode': {
        const val = nextVal().toLowerCase();
        if (val !== 'lite' && val !== 'full') {
          throw new Error(`不支持的 --mode "${val}"，仅支持 lite | full`);
        }
        opts.mode = val;
        break;
      }
      case '--platform': {
        const val = nextVal().toLowerCase();
        if (val !== 'win32' && val !== 'darwin' && val !== 'linux') {
          throw new Error(`不支持的 --platform "${val}"，仅支持 win32 | darwin | linux`);
        }
        opts.platform = val;
        break;
      }
      case '--arch': {
        const val = nextVal().toLowerCase();
        if (val !== 'x64' && val !== 'arm64') {
          throw new Error(`不支持的 --arch "${val}"，仅支持 x64 | arm64`);
        }
        opts.arch = val;
        break;
      }
      case '--backend': {
        const val = nextVal().toLowerCase();
        if (val !== 'cpu' && val !== 'vulkan' && val !== 'metal') {
          throw new Error(`不支持的 --backend "${val}"，仅支持 cpu | vulkan | metal`);
        }
        opts.backend = val;
        break;
      }
      case '--cache-dir':
        opts.cacheDir = path.resolve(nextVal());
        break;
      case '--source':
      case '--source-root':
        opts.source = path.resolve(nextVal());
        break;
      case '--research-engine-dir':
        opts.researchEngineDir = path.resolve(nextVal());
        opts.researchEngineExplicit = true;
        break;
      case '--dest':
        opts.dest = path.resolve(nextVal());
        break;
      case '--force':
        opts.force = true;
        break;
      case '--force-copy':
        opts.forceCopy = true;
        break;
      case '--skip-embedding':
        opts.skipEmbedding = true;
        break;
      case '--skip-mineru':
        opts.skipMineru = true;
        break;
      case '--skip-research-engine':
        opts.skipResearchEngine = true;
        break;
      case '--receipt':
        opts.receipt = path.resolve(nextVal());
        break;
      case '--json-out':
        opts.jsonOut = path.resolve(nextVal());
        break;
      case '--timeout': {
        const n = Number(nextVal());
        if (!Number.isFinite(n) || n <= 0) throw new Error(`无效 --timeout: ${n}`);
        opts.timeoutSec = n;
        break;
      }
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }

  if (!opts.action) {
    printHelp();
    throw new Error('请指定操作：--ensure-cache | --dry-run | --stage | --unstage');
  }
  if (opts.timeoutSec === null) {
    opts.timeoutSec = opts.action === 'dry-run' ? 120 : 600;
  }
  return opts;
}

async function main() {
  try {
    const opts = parseCli(process.argv.slice(2));
    let code = 0;
    if (opts.action === 'ensure-cache') code = await doEnsureCache(opts);
    else if (opts.action === 'dry-run') code = await doDryRun(opts);
    else if (opts.action === 'stage') code = await doStage(opts);
    else if (opts.action === 'unstage') code = await doUnstage(opts);
    process.exit(code);
  } catch (err) {
    if (err instanceof TimeoutCircuitBreaker) {
      logErr(err.message);
      process.exit(124);
    }
    logErr(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] && normPath(process.argv[1]) === normPath(__filename)) {
  void main();
}
