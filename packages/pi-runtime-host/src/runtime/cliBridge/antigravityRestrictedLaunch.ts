import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { defaultAgyPoolDeps } from '@closure/model-protocols';
import { resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';
import { assertAgyRestrictedRelease } from './agyRuntimeReleaseGuard';
import { startAgyPosixSandboxProcess } from './antigravityPosixSandbox';

// Pinned win32-x64 restricted launch helper integrity (mirrors apps/desktop/client/shell/resources/agy-bridge/native/win32-x64/integrity.json).
const AGY_WIN32_X64_HELPER_INTEGRITY = Object.freeze({
  name: 'closure-agy-launch.exe',
  sha256: '6aa1c96ca35cc57e128ac19eb522a636ffaa9df22f6f540f7ea2d55322ce20f1',
  arch: 'x64',
  platform: 'win32',
  protocol: 2,
});

type Child = ReturnType<ReturnType<typeof defaultAgyPoolDeps>['spawn']>;
export interface AgyRestrictedPermit {
  readonly executable: string;
  readonly args: readonly string[];
  readonly sourceDigest: string;
  readonly cwd: string;
  readonly home: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  /** Main-owned generation has no elapsed budget; setup and metadata stay bounded. */
  readonly generation?: true;
  readonly pipe?: { readonly name: string; assertCurrent(): Promise<void> };
  readonly runtime?: {
    readonly directory: string;
    readonly executable: string;
    readonly executableDigest: string;
    assertCurrent(signal?: AbortSignal): Promise<void>;
  };
  /** Main-only fixed built-in Node stdio smoke, never a vendor/model command. */
  readonly runtimeSmoke?: boolean;
  /** Fixed owned MCP initialize/list/EOF preflight; never author/tool input. */
  readonly mcpPreflight?: boolean;
  /** Opt-in reusable Win32 restricted binary slot cache (`<tmpdir>/closure-agy-bin-cache/<digest>/slot-<k>`). */
  readonly reuseRestrictedBinaryCache?: boolean;
  assertCurrent(): Promise<void>;
}
type ClosedProof = {
  type: 'closed';
  ok: boolean;
  stage: string;
  win32: number;
  childExit: number;
  resumed: boolean;
  jobEmpty: boolean;
  restored: boolean;
};
const pendingPipes = new Map<string, Set<Promise<void>>>();
export const MAX_RESTRICTED_STDOUT_LINE_CHARS = 16 * 1024 * 1024;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const clampTimeoutDelay = (ms: number) => Math.min(MAX_TIMEOUT_DELAY_MS, Math.max(1, ms));
const fail: (reason: string) => never = (reason: string): never => {
  throw new Error(`cli-native-restricted-${reason}`);
};

const MAX_BINARY_CACHE_SLOTS = 64;
const MAX_BINARY_CACHE_DIGESTS = 2;
const activeBinaryCacheSlots = new Set<string>();
const quarantinedBinaryCacheSlots = new Set<string>();
const cachedSlotExeWitnesses = new Map<
  string,
  { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }
>();

type CheckedOutBinarySlot = {
  readonly slotKey: string;
  readonly slotDir: string;
  readonly lockFile: string;
  readonly exePath: string;
};

async function pruneOldBinaryCacheDigests(cacheRoot: string, currentDigest: string): Promise<void> {
  try {
    const entries = await fs.readdir(cacheRoot, { withFileTypes: true });
    const digestDirs: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const fullPath = path.join(cacheRoot, entry.name);
      const stat = await fs.lstat(fullPath).catch(() => undefined);
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
      digestDirs.push({ name: entry.name, fullPath, mtimeMs: stat.mtimeMs });
    }
    if (digestDirs.length <= MAX_BINARY_CACHE_DIGESTS) return;
    digestDirs.sort((a, b) => {
      if (a.name === currentDigest) return -1;
      if (b.name === currentDigest) return 1;
      return b.mtimeMs - a.mtimeMs;
    });
    for (const candidate of digestDirs.slice(MAX_BINARY_CACHE_DIGESTS)) {
      const childNames = await fs.readdir(candidate.fullPath).catch(() => undefined);
      if (!childNames) continue;
      let busyOrQuarantined = false;
      for (const name of childNames) {
        if (name.endsWith('.lock')) {
          busyOrQuarantined = true;
          break;
        }
        const slotCandidate = path.join(candidate.fullPath, name);
        const key = slotCandidate.toLowerCase();
        if (activeBinaryCacheSlots.has(key) || quarantinedBinaryCacheSlots.has(key)) {
          busyOrQuarantined = true;
          break;
        }
        const slotFiles = await fs.readdir(slotCandidate).catch(() => []);
        if (slotFiles.some((f) => f === 'marker.json' || /^acl-[1-5]\.sddl$/.test(f))) {
          busyOrQuarantined = true;
          break;
        }
      }
      if (busyOrQuarantined) continue;
      for (const name of childNames) {
        const slotPath = path.join(candidate.fullPath, name);
        cachedSlotExeWitnesses.delete(slotPath.toLowerCase());
        await fs.unlink(path.join(slotPath, 'agy.exe')).catch(() => {});
        await fs.rmdir(slotPath).catch(() => {});
      }
      await fs.rmdir(candidate.fullPath).catch(() => {});
    }
  } catch {
    /* Best-effort cache eviction never blocks execution. */
  }
}

function isProcessDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
  }
}

async function tryReclaimDeadBinarySlotLock(
  lockFile: string,
  rawSlotDir: string,
  nonce: string,
): Promise<boolean> {
  try {
    const markerStat = await fs
      .lstat(path.join(rawSlotDir, 'marker.json'))
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return undefined;
        throw err;
      });
    if (markerStat !== undefined) return false;

    const beforeStat = await fs.lstat(lockFile, { bigint: true });
    if (!beforeStat.isFile() || beforeStat.isSymbolicLink() || beforeStat.size > 4096n)
      return false;
    const rawLock = await fs.readFile(lockFile, 'utf8');
    const parsed: unknown = JSON.parse(rawLock);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const pid = (parsed as { pid?: unknown }).pid;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid)
      return false;
    if (!isProcessDead(pid)) return false;

    const afterMarker = await fs
      .lstat(path.join(rawSlotDir, 'marker.json'))
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return undefined;
        throw err;
      });
    if (afterMarker !== undefined) return false;

    const afterStat = await fs.lstat(lockFile, { bigint: true });
    if (
      !afterStat.isFile() ||
      afterStat.isSymbolicLink() ||
      afterStat.dev !== beforeStat.dev ||
      afterStat.ino !== beforeStat.ino ||
      afterStat.size !== beforeStat.size ||
      afterStat.mtimeNs !== beforeStat.mtimeNs
    ) {
      return false;
    }

    const tombstone = `${lockFile}.stale-${nonce}`;
    await fs.rename(lockFile, tombstone);
    await fs.unlink(tombstone).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function checkoutRestrictedBinarySlot(
  executable: string,
  sourceDigest: string,
  nonce: string,
  rootMarker: string,
): Promise<CheckedOutBinarySlot> {
  if (!/^[a-f0-9]{64}$/.test(sourceDigest)) fail('source-identity');
  const cacheRoot = path.join(os.tmpdir(), 'closure-agy-bin-cache');
  await fs.mkdir(cacheRoot, { recursive: true });
  const canonicalCacheRoot = await fs.realpath(cacheRoot);
  const digestDir = path.join(canonicalCacheRoot, sourceDigest);
  await fs.mkdir(digestDir, { recursive: true });
  const digestStat = await fs.lstat(digestDir);
  if (
    !digestStat.isDirectory() ||
    digestStat.isSymbolicLink() ||
    (await fs.realpath(digestDir)) !== digestDir
  ) {
    fail('owner-path');
  }
  await fs.utimes(digestDir, new Date(), new Date()).catch(() => {});
  await pruneOldBinaryCacheDigests(canonicalCacheRoot, sourceDigest);

  for (let index = 0; index < MAX_BINARY_CACHE_SLOTS; index++) {
    const rawSlotDir = path.join(digestDir, `slot-${index}`);
    const prelimKey = rawSlotDir.toLowerCase();
    if (activeBinaryCacheSlots.has(prelimKey) || quarantinedBinaryCacheSlots.has(prelimKey))
      continue;
    const lockFile = path.join(digestDir, `slot-${index}.lock`);
    const lockPayload = JSON.stringify({ pid: process.pid, nonce, at: Date.now() });
    try {
      await fs.writeFile(lockFile, lockPayload, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (await tryReclaimDeadBinarySlotLock(lockFile, rawSlotDir, nonce)) {
          try {
            await fs.writeFile(lockFile, lockPayload, { flag: 'wx', mode: 0o600 });
          } catch (retryError) {
            if ((retryError as NodeJS.ErrnoException).code === 'EEXIST') continue;
            throw retryError;
          }
        } else {
          continue;
        }
      } else {
        throw error;
      }
    }

    let slotKey = prelimKey;
    try {
      await fs.mkdir(rawSlotDir, { recursive: true });
      const slotDir = await fs.realpath(rawSlotDir);
      slotKey = slotDir.toLowerCase();
      const slotStat = await fs.lstat(slotDir);
      if (!slotStat.isDirectory() || slotStat.isSymbolicLink()) fail('owner-path');

      // If a previous crashed process left marker.json in this slot without lock, quarantine and skip it.
      const existingEntries = await fs.readdir(slotDir);
      if (existingEntries.includes('marker.json')) {
        quarantinedBinaryCacheSlots.add(slotKey);
        continue;
      }

      activeBinaryCacheSlots.add(slotKey);
      const exePath = path.join(slotDir, 'agy.exe');
      const existingExe = await fs
        .lstat(exePath, { bigint: true })
        .catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return undefined;
          throw err;
        });
      const witness = cachedSlotExeWitnesses.get(slotKey);
      let reusable = false;
      if (existingExe && existingExe.isFile() && !existingExe.isSymbolicLink()) {
        if (
          witness &&
          existingExe.dev === witness.dev &&
          existingExe.ino === witness.ino &&
          existingExe.size === witness.size &&
          existingExe.mtimeNs === witness.mtimeNs
        ) {
          reusable = true;
        } else if (!witness) {
          const verifiedDigest = createHash('sha256')
            .update(await fs.readFile(exePath))
            .digest('hex');
          if (verifiedDigest === sourceDigest) {
            const afterStat = await fs.lstat(exePath, { bigint: true });
            if (
              afterStat.isFile() &&
              !afterStat.isSymbolicLink() &&
              afterStat.dev === existingExe.dev &&
              afterStat.ino === existingExe.ino &&
              afterStat.size === existingExe.size &&
              afterStat.mtimeNs === existingExe.mtimeNs
            ) {
              cachedSlotExeWitnesses.set(slotKey, {
                dev: afterStat.dev,
                ino: afterStat.ino,
                size: afterStat.size,
                mtimeNs: afterStat.mtimeNs,
              });
              reusable = true;
            }
          }
        }
      }

      if (!reusable) {
        if (existingExe) await fs.unlink(exePath);
        const tmpExe = path.join(slotDir, `agy.exe.${nonce}.tmp`);
        await fs.copyFile(executable, tmpExe);
        const tmpStat = await fs.lstat(tmpExe, { bigint: true });
        if (!tmpStat.isFile() || tmpStat.isSymbolicLink()) {
          await fs.unlink(tmpExe).catch(() => {});
          fail('source-identity');
        }
        const copiedDigest = createHash('sha256')
          .update(await fs.readFile(tmpExe))
          .digest('hex');
        if (copiedDigest !== sourceDigest) {
          await fs.unlink(tmpExe).catch(() => {});
          fail('source-identity');
        }
        await fs.rename(tmpExe, exePath);
        const finalStat = await fs.lstat(exePath, { bigint: true });
        cachedSlotExeWitnesses.set(slotKey, {
          dev: finalStat.dev,
          ino: finalStat.ino,
          size: finalStat.size,
          mtimeNs: finalStat.mtimeNs,
        });
      }

      for (const name of await fs.readdir(slotDir)) {
        if (/^acl-[1-5]\.sddl$/.test(name) || /^agy\.exe\..*\.tmp$/.test(name)) {
          await fs.unlink(path.join(slotDir, name));
        } else if (name !== 'agy.exe') {
          fail('unexpected-owned-file');
        }
      }
      await fs.writeFile(path.join(slotDir, 'marker.json'), rootMarker, {
        flag: 'wx',
        mode: 0o600,
      });
      return { slotKey, slotDir, lockFile, exePath };
    } catch (error) {
      activeBinaryCacheSlots.delete(slotKey);
      await fs.unlink(lockFile).catch(() => {});
      throw error;
    }
  }
  fail('slot-pool-exhausted');
}

/** Server ownership remains with the registry. Keep that exact instance alive
 * until every already-owned helper has restored its descriptor and exited. */
export function afterRestrictedAgyPipeClose(name: string, close: () => void): void {
  const pending = [...(pendingPipes.get(name) ?? [])];
  if (!pending.length) {
    close();
    return;
  }
  void Promise.allSettled(pending).then(() => close());
}

/** The helper is an app artifact, not a vendor version-admission whitelist. */
export async function resolveAgyRestrictedHelper(): Promise<string> {
  if (process.platform !== 'win32' || process.arch !== 'x64') fail('platform-unqualified');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const integrity = AGY_WIN32_X64_HELPER_INTEGRITY;
  // Bundled main chunks share dist/main. Source-only tests use the same frozen
  // resource bytes; packaged code never attempts to execute inside app.asar.
  const packaged = here.includes(`${path.sep}app.asar${path.sep}`);
  const hostPaths = resolveHostPathsPort();
  const resources =
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ||
    hostPaths.getResourcesPath();
  const baseCandidates = packaged
    ? [resources ? path.join(resources, 'agy-bridge/native/win32-x64') : '']
    : path.basename(here) === 'main'
      ? [path.resolve(here, '../agy-bridge/native/win32-x64')]
      : [
          path.resolve(here, '../../../resources/agy-bridge/native/win32-x64'),
          path.resolve(
            here,
            '../../../../../apps/desktop/client/shell/resources/agy-bridge/native/win32-x64',
          ),
          path.join(hostPaths.getAppPath(), 'resources/agy-bridge/native/win32-x64'),
        ];
  const base = baseCandidates.find((candidate) => candidate && existsSync(candidate));
  if (!base) fail('asset-unavailable');
  const file = path.join(base, integrity.name),
    canonical = await fs.realpath(file),
    stat = await fs.lstat(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    path.dirname(canonical).toLowerCase() !== (await fs.realpath(base)).toLowerCase() ||
    integrity.protocol !== 2 ||
    integrity.arch !== 'x64' ||
    createHash('sha256')
      .update(await fs.readFile(canonical))
      .digest('hex') !== integrity.sha256
  )
    fail('asset-integrity');
  return canonical;
}

function wide(value: string): Buffer {
  if (value.includes('\0') || value.length > 32760) fail('control-string');
  const size = Buffer.alloc(4);
  size.writeUInt32LE(value.length);
  return Buffer.concat([size, Buffer.from(value, 'utf16le')]);
}
function quote(value: string): string {
  if (value.includes('\0')) fail('argument');
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}
async function marker(directory: string): Promise<string> {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(directory)) !== directory)
    fail('owner-path');
  const file = path.join(directory, 'marker.json'),
    info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 32 * 1024)
    fail('owner-marker');
  const text = await fs.readFile(file, 'utf8'),
    owner: unknown = JSON.parse(text);
  if (
    owner === null ||
    typeof owner !== 'object' ||
    (owner as { pid?: unknown }).pid !== process.pid
  )
    fail('owner-marker');
  return text;
}

/** Create only a fresh runtime directory. The C operation installs its private
 * initial descriptor atomically; it cannot reset/adopt an existing object. */
export async function initializeAgyRuntimeDirectory(
  home: string,
  signal: AbortSignal,
  deadlineMs: number,
  assertCurrent: () => Promise<void>,
  onCreated?: () => void,
): Promise<Readonly<{ created: true; directory: string; dev: string; ino: string }>> {
  const check = () => {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(deadlineMs) || Date.now() >= deadlineMs)
      fail('runtime-initialization-deadline');
  };
  check();
  await assertCurrent();
  check();
  const canonical = await fs.realpath(home),
    bridge = path.join(canonical, 'bridge'),
    directory = path.join(bridge, 'runtime');
  const homeIdentity = await fs.lstat(canonical, { bigint: true }),
    bridgeIdentity = await fs.lstat(bridge, { bigint: true });
  if (
    !homeIdentity.isDirectory() ||
    homeIdentity.isSymbolicLink() ||
    !bridgeIdentity.isDirectory() ||
    bridgeIdentity.isSymbolicLink() ||
    (await fs.realpath(bridge)) !== bridge
  )
    fail('runtime-initialization-parent');
  const owner = await marker(canonical);
  const existing = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing) fail('runtime-initialization-existing');
  const helper = await resolveAgyRestrictedHelper();
  check();
  await assertCurrent();
  check();
  const nonce = randomBytes(32).toString('hex'),
    deadline = Buffer.alloc(8);
  deadline.writeBigUInt64LE(BigInt(deadlineMs));
  const config = Buffer.concat([
    Buffer.from('AGYI0001'),
    deadline,
    wide(nonce),
    wide(canonical),
    wide(owner),
  ]);
  const child = spawn(helper, ['--initialize-runtime', nonce], {
    windowsHide: true,
    shell: false,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = 0,
    primary: unknown;
  const actualClose = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const abort = () => {
    primary ??= signal.reason ?? new DOMException('Runtime initialization cancelled', 'AbortError');
    child.kill();
  };
  child.stdin!.on('error', (error) => {
    primary ??= error;
  });
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (text: string) => {
    stdout += text;
    if (stdout.length > 4096) {
      primary ??= new Error('cli-native-restricted-runtime-initialization-output');
      child.kill();
    }
  });
  child.stderr!.on('data', (data: Buffer) => {
    if ((stderr += data.length) > 1024) {
      primary ??= new Error('cli-native-restricted-runtime-initialization-output');
      child.kill();
    }
  });
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => {
      primary ??= new Error('cli-native-restricted-runtime-initialization-deadline');
      child.kill();
    },
    clampTimeoutDelay(deadlineMs - Date.now()),
  );
  try {
    child.stdin!.end(config, () => config.fill(0));
    if (signal.aborted) abort();
    const code = await closed;
    if (primary) throw primary;
    if (code !== 0 || stderr || !stdout.endsWith('\n')) fail('runtime-initialization-unproved');
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      fail('runtime-initialization-unproved');
    const frame = parsed as Record<string, unknown>;
    if (
      Object.keys(frame).sort().join(',') !==
        'birth,created,descriptor,dev,empty,ino,protected,type,userSystemOnly' ||
      frame.type !== 'runtime-created' ||
      frame.created !== true ||
      frame.empty !== true ||
      frame.protected !== true ||
      frame.userSystemOnly !== true ||
      ![frame.dev, frame.ino, frame.birth].every(
        (value) => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(value),
      ) ||
      typeof frame.descriptor !== 'string' ||
      frame.descriptor.length > 2048 ||
      !frame.descriptor.includes('D:P')
    )
      fail('runtime-initialization-unproved');
    const info = await fs.lstat(directory, { bigint: true });
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (await fs.realpath(directory)) !== directory ||
      String(info.dev) !== frame.dev ||
      String(info.ino) !== frame.ino ||
      info.birthtimeNs !== (BigInt(frame.birth as string) - 116444736000000000n) * 100n ||
      (await fs.readdir(directory)).length
    )
      fail('runtime-initialization-identity');
    const currentHome = await fs.lstat(canonical, { bigint: true }),
      currentBridge = await fs.lstat(bridge, { bigint: true });
    if (
      currentHome.dev !== homeIdentity.dev ||
      currentHome.ino !== homeIdentity.ino ||
      currentBridge.dev !== bridgeIdentity.dev ||
      currentBridge.ino !== bridgeIdentity.ino ||
      (await marker(canonical)) !== owner ||
      (await fs.realpath(bridge)) !== bridge
    )
      fail('runtime-initialization-parent');
    onCreated?.(); // Cleanup ownership only, never permission to execute/release.
    check();
    await assertCurrent();
    check();
    return Object.freeze({
      created: true,
      directory,
      dev: frame.dev as string,
      ino: frame.ino as string,
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await actualClose;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    config.fill(0);
  }
}

/** Fixed readonly app-helper operation; no vendor/model process or ACL effect.
 * The caller supplies only its already captured source/owned witness paths. */
export async function attestAgyRuntimeAttributes(
  paths: readonly string[],
  signal: AbortSignal,
  deadlineMs: number,
): Promise<readonly { attributes: number; error: number }[]> {
  const check = () => {
    if (signal.aborted)
      throw signal.reason ?? new DOMException('Runtime attestation cancelled', 'AbortError');
    if (!Number.isSafeInteger(deadlineMs) || Date.now() >= deadlineMs) fail('attributes-deadline');
  };
  check();
  if (paths.length < 1 || paths.length > 48 || paths.some((file) => !/^[A-Za-z]:\\/.test(file)))
    fail('attributes-paths');
  const helper = await resolveAgyRestrictedHelper();
  check();
  const nonce = randomBytes(32).toString('hex'),
    size = Buffer.alloc(4),
    deadline = Buffer.alloc(8);
  size.writeUInt32LE(paths.length);
  deadline.writeBigUInt64LE(BigInt(deadlineMs));
  const config = Buffer.concat([
    Buffer.from('AGYA0001'),
    deadline,
    wide(nonce),
    size,
    ...paths.map(wide),
  ]);
  // Direct opaque stdio belongs to this exact verified app-helper object. This
  // readonly operation has no child/ACL effects and no discoverable pipe port.
  const child = spawn(helper, ['--attributes', nonce], {
    windowsHide: true,
    shell: false,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let primary: unknown,
    stdout = '',
    stderr = 0;
  const abort = () => {
    primary ??= signal.reason ?? new DOMException('Runtime attestation cancelled', 'AbortError');
    child.kill();
  };
  const actualClose = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  child.stdin!.on('error', (error) => {
    primary ??= error;
  });
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (text: string) => {
    stdout += text;
    if (stdout.length > 8192) {
      primary ??= new Error('cli-native-restricted-attributes-output');
      child.kill();
    }
  });
  child.stderr!.on('data', (chunk: Buffer) => {
    if ((stderr += chunk.length) > 1024) {
      primary ??= new Error('cli-native-restricted-attributes-output');
      child.kill();
    }
  });
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => {
      primary ??= new Error('cli-native-restricted-attributes-deadline');
      child.kill();
    },
    clampTimeoutDelay(deadlineMs - Date.now()),
  );
  try {
    child.stdin!.end(config, () => config.fill(0));
    if (signal.aborted) abort();
    const code = await closed;
    if (primary) throw primary;
    check();
    if (code !== 0 || stderr || !stdout.endsWith('\n')) fail('attributes-proof');
    const frame: unknown = JSON.parse(stdout);
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) fail('attributes-proof');
    const value = frame as { type?: unknown; items?: unknown };
    if (
      Object.keys(value).sort().join(',') !== 'items,type' ||
      value.type !== 'attributes' ||
      !Array.isArray(value.items) ||
      value.items.length !== paths.length
    )
      fail('attributes-proof');
    const items = value.items as unknown[];
    return items.map((item) => {
      if (
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        Object.keys(item).sort().join(',') !== 'attributes,error'
      )
        fail('attributes-proof');
      const row = item as { attributes: number; error: number };
      if (
        ![row.attributes, row.error].every(
          (x) => Number.isSafeInteger(x) && x >= 0 && x <= 0xffffffff,
        ) ||
        (row.error === 0) === (row.attributes === 0xffffffff)
      )
        fail('attributes-proof');
      return row;
    });
  } finally {
    // Even error/abort waits this exact helper's actual close; it has no child.
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await actualClose;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    config.fill(0);
  }
}

/** Always asynchronous behind the existing synchronous pool facade. The facade
 * never exposes author stdin until suspended-token/Job/ACL and original main
 * authority have both been rechecked. No raw vendor spawn or taskkill exists. */
export function agyRestrictedInvocationDeadline(
  input: Pick<AgyRestrictedPermit, 'deadlineMs' | 'generation' | 'runtimeSmoke' | 'mcpPreflight'>,
): number {
  if (input.generation) {
    if (input.runtimeSmoke || input.mcpPreflight) fail('generation-mode');
    return 0;
  }
  if (!Number.isSafeInteger(input.deadlineMs) || input.deadlineMs <= Date.now())
    fail('deadline-exceeded');
  return input.deadlineMs;
}
export function startAgyRestrictedProcess(input: AgyRestrictedPermit): {
  child: Child;
  closed: Promise<void>;
} {
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const posixResult = startAgyPosixSandboxProcess(input);
    if (input.pipe) {
      const set = pendingPipes.get(input.pipe.name) ?? new Set<Promise<void>>();
      set.add(posixResult.closed);
      pendingPipes.set(input.pipe.name, set);
      void posixResult.closed
        .finally(() => {
          set.delete(posixResult.closed);
          if (!set.size) pendingPipes.delete(input.pipe!.name);
        })
        .catch(() => {});
    }
    return posixResult;
  }

  const lines = new Set<(line: string) => void>(),
    errors = new Set<(text: string) => void>(),
    exits = new Set<(code: number | null) => void>();
  let ended = false,
    killed = false,
    stdinEnded = false,
    code: number | null = null;
  let control: Socket | undefined,
    proc: ReturnType<typeof spawn> | undefined,
    root: string | undefined;
  let checkedOutSlot: CheckedOutBinarySlot | undefined;
  let release!: () => void, refuse!: (error: unknown) => void;
  const admitted = new Promise<void>((resolve, reject) => {
    release = resolve;
    refuse = reject;
  });
  void admitted.catch(() => {});
  let primary: unknown, closedProof: ClosedProof | undefined, restorationFailure: Error | undefined;
  let readySeen = false,
    released = false;
  const startupDeadline = Date.now() + 60_000;
  let helperClosed: Promise<number | null> | undefined;
  let killWatchdog: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    if (killed || input.signal.aborted) throw new DOMException('CLI turn cancelled', 'AbortError');
    if (
      input.generation ? !released && Date.now() >= startupDeadline : Date.now() >= input.deadlineMs
    )
      fail('deadline-exceeded');
  };
  const gate = () => assertAgyRestrictedRelease(input, check);
  const kill = () => {
    if (killed || ended) return;
    killed = true;
    refuse(new DOMException('CLI turn cancelled', 'AbortError'));
    // Windows named pipes are duplex handles, not TCP half-close streams.
    // Ending here can disconnect the receive side before native restoration
    // sends its terminal proof. Keep the control reader until actual close.
    control?.write('X');
    // This is the exact app-owned helper object, never a discovered PID or the
    // selected CLI. Its sole Job handle enforces descendant termination even
    // if the helper cannot finish its graceful cleanup. Missing native proof
    // remains a failure and retains the owned paths and their ACL backups.
    killWatchdog = setTimeout(() => {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        primary ??= new Error('cli-native-restricted-helper-close-timeout');
        proc.kill();
      }
    }, 4000);
  };
  const closed = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    let listening = false;
    const nonce = randomBytes(32).toString('hex');
    const useSlotPool = Boolean(
      input.reuseRestrictedBinaryCache && !input.runtimeSmoke && !input.mcpPreflight,
    );
    try {
      check();
      const helper = await resolveAgyRestrictedHelper();
      check();
      const home = await fs.realpath(input.home),
        cwd = await fs.realpath(input.cwd);
      const homeMarker = await marker(home),
        cwdMarker = cwd === home ? homeMarker : await marker(cwd);
      const runtimePath = input.runtime?.directory ?? '';
      if (
        input.runtime &&
        (runtimePath !== path.join(home, 'bridge', 'runtime') ||
          input.runtime.executable !== path.join(runtimePath, 'closure-runtime.exe') ||
          (await fs.realpath(runtimePath)) !== runtimePath)
      )
        fail('runtime-owner');
      if (
        input.runtimeSmoke &&
        (!input.runtime ||
          input.executable !== input.runtime.executable ||
          input.sourceDigest !== input.runtime.executableDigest ||
          input.args.length !== 0 ||
          input.pipe ||
          input.environment.ELECTRON_RUN_AS_NODE !== '1')
      )
        fail('runtime-smoke-proof');
      if (
        input.mcpPreflight &&
        (input.runtimeSmoke ||
          !input.runtime ||
          input.executable !== input.runtime.executable ||
          input.sourceDigest !== input.runtime.executableDigest ||
          input.args.length !== 0 ||
          !input.pipe ||
          input.environment.ELECTRON_RUN_AS_NODE !== '1' ||
          input.environment.CLOSURE_BRIDGE_NATIVE_ONLY !== '1' ||
          input.environment.CLOSURE_BRIDGE_PIPE !== input.pipe.name ||
          !/^[a-f0-9]{64}$/.test(input.environment.CLOSURE_BRIDGE_TOKEN ?? '') ||
          input.environment.CLOSURE_BRIDGE_TOOLS_JSON !== undefined)
      )
        fail('mcp-preflight-proof');
      const runtimeMarker = runtimePath ? await marker(runtimePath) : '';
      const rootMarker = JSON.stringify({ pid: process.pid, marker: nonce });
      let execution: string;
      if (useSlotPool) {
        checkedOutSlot = await checkoutRestrictedBinarySlot(
          input.executable,
          input.sourceDigest,
          nonce,
          rootMarker,
        );
        root = checkedOutSlot.slotDir;
        execution = checkedOutSlot.exePath;
        check();
      } else {
        root = await fs.realpath(
          await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-restricted-')),
        );
        await fs.writeFile(path.join(root, 'marker.json'), rootMarker, { flag: 'wx', mode: 0o600 });
        execution =
          input.runtimeSmoke || input.mcpPreflight
            ? input.runtime!.executable
            : path.join(root, 'agy.exe');
        // Immutable execution copy: capture after copy, never mutate source ACLs.
        if (!input.runtimeSmoke && !input.mcpPreflight)
          await fs.copyFile(input.executable, execution);
        check();
      }
      if (!/^[a-f0-9]{64}$/.test(input.sourceDigest)) fail('source-identity');
      const pipe = `\\\\.\\pipe\\closure-agy-control-${nonce}`;
      const effectiveEnv: Record<string, string> = {
        ...input.environment,
        ...(input.mcpPreflight && !input.environment.NODE_OPTIONS
          ? { NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main' }
          : {}),
      };
      const environment =
        Object.entries(effectiveEnv)
          .sort(([a], [b]) => a.localeCompare(b, 'en'))
          .map(([k, v]) => {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || v.includes('\0') || /^SSH_/i.test(k))
              fail('environment');
            return `${k}=${v}`;
          })
          .join('\0') + '\0\0';
      if (input.environment.HOME !== home || input.environment.USERPROFILE !== home)
        fail('environment');
      const envSize = Buffer.alloc(4);
      envSize.writeUInt32LE(environment.length);
      const originalDeadline = Buffer.alloc(8);
      originalDeadline.writeBigUInt64LE(BigInt(agyRestrictedInvocationDeadline(input)));
      const mode = Buffer.alloc(4);
      mode.writeUInt32LE(input.mcpPreflight ? 2 : input.runtimeSmoke ? 1 : 0);
      const config = Buffer.concat([
        Buffer.from('AGYL0002'),
        originalDeadline,
        mode,
        ...[
          nonce,
          root,
          rootMarker,
          execution,
          cwd,
          home,
          homeMarker,
          cwdMarker,
          input.pipe?.name ?? '',
          runtimePath,
          runtimeMarker,
          [execution, ...input.args].map(quote).join(' '),
        ].map(wide),
        envSize,
        Buffer.from(environment, 'utf16le'),
      ]);
      let resolveProof!: () => void, rejectProof!: (error: unknown) => void;
      const proof = new Promise<void>((resolve, reject) => {
        resolveProof = resolve;
        rejectProof = reject;
      });
      void proof.catch(() => {});
      server = createServer((socket) => {
        if (control || killed) {
          socket.destroy();
          return;
        }
        control = socket;
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('error', (error) => {
          primary ??= error;
          rejectProof(error);
          kill();
        });
        socket.on('end', () => {
          if (!closedProof) {
            primary ??= new Error('cli-native-restricted-control-eof');
            rejectProof(primary);
            kill();
          }
        });
        socket.on('data', (chunk) => {
          buffer += chunk;
          if (buffer.length > 64 * 1024) {
            primary ??= new Error('cli-native-restricted-control-limit');
            rejectProof(primary);
            kill();
            return;
          }
          let at: number;
          while ((at = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + 1);
            void (async () => {
              const value: unknown = JSON.parse(line);
              if (!value || typeof value !== 'object') fail('control-frame');
              const frame = value as Record<string, unknown>;
              if (frame.type === 'ready') {
                if (
                  readySeen ||
                  closedProof ||
                  Object.keys(frame).sort().join(',') !==
                    'birth,copySha256,denyOnly,job,parentPid,pid,privileges,runtimeRx,type' ||
                  frame.parentPid !== proc?.pid ||
                  !Number.isSafeInteger(frame.pid) ||
                  Number(frame.pid) <= 0 ||
                  frame.pid === proc?.pid ||
                  typeof frame.birth !== 'string' ||
                  !/^\d{17,20}$/.test(frame.birth) ||
                  frame.denyOnly !== true ||
                  frame.job !== true ||
                  frame.privileges !== 'change-notify-only' ||
                  frame.copySha256 !== input.sourceDigest ||
                  frame.runtimeRx !== Boolean(input.runtime)
                )
                  fail('child-proof');
                readySeen = true;
                check();
                if (
                  (await marker(root!)) !== rootMarker ||
                  (await marker(home)) !== homeMarker ||
                  (await marker(cwd)) !== cwdMarker ||
                  (runtimePath && (await marker(runtimePath)) !== runtimeMarker)
                )
                  fail('execution-owner-changed');
                await gate();
                socket.write('R');
                released = true;
                if (input.generation) clearTimeout(timer);
                release();
                if (stdinEnded) proc!.stdin!.end();
              } else if (frame.type === 'restore-failed') {
                if (
                  Object.keys(frame).sort().join(',') !== 'lease,stage,type,win32' ||
                  closedProof ||
                  !Number.isSafeInteger(frame.lease) ||
                  Number(frame.lease) < 1 ||
                  Number(frame.lease) > 5 ||
                  typeof frame.stage !== 'string' ||
                  !/^restore-[a-z-]{1,32}$/.test(frame.stage) ||
                  !Number.isSafeInteger(frame.win32) ||
                  Number(frame.win32) < 0 ||
                  Number(frame.win32) > 0xffffffff
                )
                  fail('restoration-proof');
                restorationFailure ??= new Error(
                  `cli-native-restricted-restore-failed:${String(frame.lease)}:${frame.stage}:${String(frame.win32)}`,
                );
              } else if (frame.type === 'closed') {
                if (
                  closedProof ||
                  Object.keys(frame).sort().join(',') !==
                    'childExit,jobEmpty,ok,restored,resumed,stage,type,win32' ||
                  typeof frame.ok !== 'boolean' ||
                  typeof frame.resumed !== 'boolean' ||
                  typeof frame.jobEmpty !== 'boolean' ||
                  typeof frame.restored !== 'boolean' ||
                  typeof frame.stage !== 'string' ||
                  !/^[a-z-]{1,40}$/.test(frame.stage) ||
                  !Number.isSafeInteger(frame.win32) ||
                  Number(frame.win32) < 0 ||
                  Number(frame.win32) > 0xffffffff ||
                  !Number.isSafeInteger(frame.childExit) ||
                  Number(frame.childExit) < 0 ||
                  Number(frame.childExit) > 0xffffffff ||
                  (frame.ok && !readySeen)
                )
                  fail('terminal-proof');
                closedProof = frame as unknown as ClosedProof;
                if (
                  frame.restored !== true ||
                  frame.jobEmpty !== true ||
                  (frame.ok !== true && !killed)
                ) {
                  primary ??= new Error(
                    `cli-native-restricted-close-failed:${String(frame.stage)}:${String(frame.win32)}`,
                  );
                  if (primary instanceof Error && restorationFailure)
                    Object.assign(primary, { restorationFailure });
                }
                resolveProof();
              } else fail('control-frame');
            })().catch((error) => {
              primary ??= error;
              rejectProof(error);
              kill();
            });
          }
        });
        socket.write(config, (error) => {
          config.fill(0);
          if (error) {
            primary ??= error;
            rejectProof(error);
            kill();
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(pipe, () => {
          listening = true;
          resolve();
        });
      });
      await gate();
      proc = spawn(helper, [pipe, nonce], {
        windowsHide: true,
        shell: false,
        cwd: root,
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      helperClosed = new Promise<number | null>((resolve, reject) => {
        proc!.once('error', reject);
        proc!.once('close', resolve);
      });
      void helperClosed.catch(() => {});
      let tail = '';
      let stdoutOverflowed = false;
      const tripStdoutLimit = () => {
        stdoutOverflowed = true;
        tail = '';
        primary ??= new Error('cli-native-restricted-stdout-line-limit');
        kill();
      };
      proc.stdin!.on('error', () => {});
      proc.stdout!.setEncoding('utf8');
      proc.stdout!.on('data', (chunk: string) => {
        if (stdoutOverflowed) return;
        const firstNewline = chunk.indexOf('\n');
        if (
          (firstNewline === -1 ? tail.length + chunk.length : tail.length + firstNewline) >
          MAX_RESTRICTED_STDOUT_LINE_CHARS
        ) {
          tripStdoutLimit();
          return;
        }
        tail += chunk;
        let at: number;
        while ((at = tail.indexOf('\n')) !== -1) {
          if (at > MAX_RESTRICTED_STDOUT_LINE_CHARS) {
            tripStdoutLimit();
            return;
          }
          const line = tail.slice(0, at);
          tail = tail.slice(at + 1);
          for (const callback of lines) callback(line);
        }
        if (tail.length > MAX_RESTRICTED_STDOUT_LINE_CHARS) tripStdoutLimit();
      });
      proc.stdout!.on('end', () => {
        if (!stdoutOverflowed && tail) for (const callback of lines) callback(tail);
        tail = '';
      });
      proc.stderr!.setEncoding('utf8');
      proc.stderr!.on('data', (chunk: string) => {
        for (const callback of errors) callback(chunk);
      });
      input.signal.addEventListener('abort', kill, { once: true });
      if (!input.generation || !released)
        timer = setTimeout(
          kill,
          clampTimeoutDelay((input.generation ? startupDeadline : input.deadlineMs) - Date.now()),
        );
      if (killed || input.signal.aborted) kill();
      const helperCode = await helperClosed;
      // close is after raw stdout/stderr EOF. A native terminal proof is still
      // required: helper death alone does not pretend ACL restoration succeeded.
      if (!closedProof) fail('missing-close-proof');
      await proof;
      if (primary) throw primary;
      if (helperCode !== 0 && !killed) fail('helper-failed');
      code = killed ? null : closedProof!.childExit;
    } catch (error) {
      primary ??= error;
      refuse(primary);
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', kill);
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        kill();
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            helperClosed,
            new Promise<never>((_resolve, reject) => {
              closeTimer = setTimeout(
                () => reject(new Error('cli-native-restricted-helper-close-timeout')),
                5000,
              );
            }),
          ]);
        } catch (error) {
          primary ??= error;
        } finally {
          clearTimeout(closeTimer);
        }
      }
      clearTimeout(killWatchdog);
      control?.destroy();
      if (listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
      if (checkedOutSlot) {
        const slot = checkedOutSlot;
        const canReturnToPool = Boolean(
          closedProof?.restored && closedProof.jobEmpty && (closedProof.ok || killed),
        );
        try {
          if (canReturnToPool) {
            await (async () => {
              const expectedOwner = JSON.stringify({ pid: process.pid, marker: nonce });
              const cleanupDeadline = Date.now() + 5000;
              const transientLock = (err: unknown) =>
                ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(
                  (err as NodeJS.ErrnoException)?.code ?? '',
                );
              for (let retry = 0; ; retry++) {
                if (
                  (await fs.realpath(slot.slotDir)) !== slot.slotDir ||
                  (await marker(slot.slotDir)) !== expectedOwner
                )
                  throw new Error('cli-native-restricted-owner-changed');
                try {
                  for (const name of await fs.readdir(slot.slotDir)) {
                    if (!/^(?:agy\.exe|marker\.json|acl-[1-5]\.sddl)$/.test(name))
                      fail('unexpected-owned-file');
                    if (name !== 'agy.exe' && name !== 'marker.json')
                      await fs.unlink(path.join(slot.slotDir, name));
                  }
                  break;
                } catch (error) {
                  if (
                    retry >= 8 ||
                    Date.now() + 50 * (retry + 1) >= cleanupDeadline ||
                    !transientLock(error)
                  )
                    throw error;
                  await new Promise<void>((resolve) => setTimeout(resolve, 50 * (retry + 1)));
                }
              }
              if (
                (await fs.realpath(slot.slotDir)) !== slot.slotDir ||
                (await marker(slot.slotDir)) !== expectedOwner
              )
                throw new Error('cli-native-restricted-owner-changed');
              await fs.unlink(path.join(slot.slotDir, 'marker.json'));
              await fs.unlink(slot.lockFile).catch(() => {});
              activeBinaryCacheSlots.delete(slot.slotKey);
            })();
          } else {
            quarantinedBinaryCacheSlots.add(slot.slotKey);
            activeBinaryCacheSlots.delete(slot.slotKey);
          }
        } catch (error) {
          quarantinedBinaryCacheSlots.add(slot.slotKey);
          activeBinaryCacheSlots.delete(slot.slotKey);
          primary ??= error;
        }
      } else {
        try {
          if (root && closedProof?.restored && closedProof.jobEmpty) {
            await (async () => {
              const expectedOwner = JSON.stringify({ pid: process.pid, marker: nonce });
              const cleanupDeadline = Date.now() + 5000;
              const transientLock = (err: unknown) =>
                ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(
                  (err as NodeJS.ErrnoException)?.code ?? '',
                );
              for (let retry = 0; ; retry++) {
                if ((await fs.realpath(root)) !== root || (await marker(root)) !== expectedOwner)
                  throw new Error('cli-native-restricted-owner-changed');
                try {
                  for (const name of await fs.readdir(root)) {
                    if (!/^(?:agy\.exe|marker\.json|acl-[1-5]\.sddl)$/.test(name))
                      fail('unexpected-owned-file');
                    if (name !== 'marker.json') await fs.unlink(path.join(root, name));
                  }
                  break;
                } catch (error) {
                  if (
                    retry >= 8 ||
                    Date.now() + 50 * (retry + 1) >= cleanupDeadline ||
                    !transientLock(error)
                  )
                    throw error;
                  await new Promise<void>((resolve) => setTimeout(resolve, 50 * (retry + 1)));
                }
              }
              if ((await fs.realpath(root)) !== root || (await marker(root)) !== expectedOwner)
                throw new Error('cli-native-restricted-owner-changed');
              await fs.unlink(path.join(root, 'marker.json'));
              for (let retry = 0; ; retry++) {
                if ((await fs.realpath(root)) !== root)
                  throw new Error('cli-native-restricted-owner-changed');
                try {
                  await fs.rmdir(root);
                  break;
                } catch (error) {
                  if (
                    retry >= 8 ||
                    Date.now() + 50 * (retry + 1) >= cleanupDeadline ||
                    !transientLock(error)
                  )
                    throw error;
                  await new Promise<void>((resolve) => setTimeout(resolve, 50 * (retry + 1)));
                }
              }
            })();
          }
        } catch (error) {
          primary ??= error;
        }
      }
      ended = true;
      if (primary) {
        for (const callback of errors)
          callback(primary instanceof Error ? primary.message : 'cli-native-restricted-failed');
      }
      for (const callback of exits) callback(primary ? null : code);
    }
    if (primary) throw primary;
  })();
  void closed.catch(() => {});
  if (input.pipe) {
    const set = pendingPipes.get(input.pipe.name) ?? new Set<Promise<void>>();
    set.add(closed);
    pendingPipes.set(input.pipe.name, set);
    void closed
      .finally(() => {
        set.delete(closed);
        if (!set.size) pendingPipes.delete(input.pipe!.name);
      })
      .catch(() => {});
  }
  const child: Child = {
    kill,
    hasExited: () => ended,
    endStdin: () => {
      stdinEnded = true;
      void admitted.then(() => proc?.stdin?.end()).catch(() => {});
    },
    async writeLine(line) {
      await admitted;
      await gate();
      if (ended || stdinEnded) fail('stdin-closed');
      await new Promise<void>((resolve, reject) =>
        proc!.stdin!.write(line.endsWith('\n') ? line : `${line}\n`, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    },
    onStdoutLine: (callback) => {
      lines.add(callback);
    },
    onStderrData: (callback) => {
      errors.add(callback);
    },
    onExit: (callback) => {
      if (ended) callback(primary ? null : code);
      else exits.add(callback);
    },
  };
  return { child, closed };
}
