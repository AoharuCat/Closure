import fs from 'node:fs/promises';
import { constants, type BigIntStats, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';

const LOCAL_DLLS = new Set([
  'ffmpeg.dll',
  'libegl.dll',
  'libglesv2.dll',
  'd3dcompiler_47.dll',
  'dxcompiler.dll',
  'dxil.dll',
  'vulkan-1.dll',
  'vk_swiftshader.dll',
]);
const NODE_DATA = ['icudtl.dat', 'v8_context_snapshot.bin', 'snapshot_blob.bin'] as const;
const MAX_FILE = 512 * 1024 * 1024,
  MAX_TOTAL = 384 * 1024 * 1024,
  MAX_FILES = 16,
  MAX_ABSENT = 128,
  CHUNK = 64 * 1024;
const capability = Symbol('main-owned-app-runtime');
type Witness = {
  reference: string;
  canonical: string;
  source: Stats;
  copy: string;
  owned: Stats;
  digest: string;
};
export type AgyMcpRuntimeAttestor = (
  paths: readonly string[],
  signal?: AbortSignal,
) => Promise<readonly { attributes: number; error: number }[]>;
export interface AgyMcpRuntimeCreation {
  readonly created: true;
  readonly directory: string;
  readonly dev: string;
  readonly ino: string;
}
/** Main-only native creator: fresh protected directory, never an existing ACL setter. */
export type AgyMcpRuntimeInitializer = (
  directory: string,
  signal?: AbortSignal,
) => Promise<Readonly<AgyMcpRuntimeCreation>>;
export interface AgyMcpRuntimeFile {
  readonly name: string;
  readonly source: string;
  readonly size: number;
  readonly sha256: string;
}
export interface AgyMcpRuntime {
  readonly executable: string;
  readonly directory: string;
  readonly sourceExecutable: string;
  readonly executableDigest: string;
  readonly files: readonly AgyMcpRuntimeFile[];
  readonly copiedBytes: number;
  readonly copyDurationMs: number;
  assertCurrent(signal?: AbortSignal): Promise<void>;
  readonly [capability]: true;
}
class RuntimeError extends Error {
  constructor(reason: string) {
    super('cli-native-mcp-runtime-' + reason);
  }
}
const fail = (reason: string): never => {
  throw new RuntimeError(reason);
};
function check(signal?: AbortSignal) {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('CLI runtime cancelled', 'AbortError');
}
const samePath = (a: string, b: string) =>
  foldPathForDenyOrKey(path.resolve(a)) === foldPathForDenyOrKey(path.resolve(b));
const identity = (
  a: { dev: number | bigint; ino: number | bigint },
  b: { dev: number | bigint; ino: number | bigint },
) => a.dev === b.dev && a.ino === b.ino;
const regular = (s: Stats, owned = false) =>
  s.isFile() &&
  !s.isSymbolicLink() &&
  (!owned || s.nlink === 1) &&
  Number.isSafeInteger(s.size) &&
  s.size > 0 &&
  s.size <= MAX_FILE;
const sameFile = (a: Stats, b: Stats, owned = false) =>
  regular(b, owned) &&
  identity(a, b) &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  (owned || a.ctimeMs === b.ctimeMs);
async function optionalStat(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
/** Node 22→24 行为变化（2026-10-20 依赖现代化实测）：Windows fs.promises.realpath 从
 * 「原样返回（8.3 短名不展开）」变为「展开为长名」（TEMP=C:\Users\NAME~1\... →
 * 长名拼写），「词法串 === realpath」式守卫在零链接的真实目录/文件上误报拒绝。
 * 改为逐级 lstat 判定引用链（自身+全部祖先）不含 symlink/junction——同一守卫语义
 * （替身/链接祖先拒绝）保留，字符串拼写恒等不再参与；Windows reparse 面另由
 * attestor 的 0x400 属性位守卫，不因本兼容放宽。 */
async function assertNoLinkChain(reference: string, reason: string): Promise<void> {
  for (let current = path.resolve(reference); ; ) {
    if ((await fs.lstat(current)).isSymbolicLink()) fail(reason);
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
async function directoryWitness(reference: string) {
  const stat = await fs.lstat(reference, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('directory-invalid');
  await assertNoLinkChain(reference, 'directory-invalid');
  return stat;
}
async function assertDirectory(reference: string, original: BigIntStats) {
  if (!identity(original, await directoryWitness(reference))) fail('directory-changed');
}
async function openFile(
  reference: string,
  parent: string,
  signal?: AbortSignal,
  expected?: Stats,
  owned = false,
) {
  check(signal);
  const stat = await fs.lstat(reference),
    canonical = await fs.realpath(reference);
  // 双侧经 realpath（Node 24 展开 8.3 短名——两侧同为最终形态才可比较）；引用链
  // 链接检测由 assertNoLinkChain 承担（原词法恒等子句的职责拆分，语义不弱化）。
  if (!regular(stat, owned) || !samePath(path.dirname(canonical), await fs.realpath(parent)))
    fail(owned ? 'owned-invalid' : 'source-invalid');
  await assertNoLinkChain(reference, owned ? 'owned-invalid' : 'source-invalid');
  if (expected && !sameFile(expected, stat, owned))
    fail(owned ? 'owned-changed' : 'source-changed');
  const handle = await fs.open(reference, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const verify = async () => {
    check(signal);
    if (
      !sameFile(stat, await handle.stat(), owned) ||
      !sameFile(stat, await fs.lstat(reference), owned) ||
      !samePath(canonical, await fs.realpath(reference))
    )
      fail(owned ? 'owned-changed' : 'source-changed');
  };
  try {
    await verify();
    return { handle, stat, canonical, verify };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
async function readAt(
  handle: FileHandle,
  at: number,
  length: number,
  size: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (!Number.isSafeInteger(at) || at < 0 || length < 0 || at + length > size) fail('pe-bounds');
  const result = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    check(signal);
    const { bytesRead } = await handle.read(result, offset, length - offset, at + offset);
    if (!bytesRead) fail('pe-incomplete');
    offset += bytesRead;
  }
  return result;
}
/** Bounded AMD64 PE32+ headers and direct/delay-import names witness only the
 * copy closure. The separate restricted native smoke proves execution. */
async function imports(handle: FileHandle, size: number, signal?: AbortSignal): Promise<string[]> {
  const dos = await readAt(handle, 0, 64, size, signal);
  if (dos.readUInt16LE(0) !== 0x5a4d) fail('pe-format');
  const pe = dos.readUInt32LE(0x3c);
  if (pe > 1024 * 1024) fail('pe-bounds');
  const header = await readAt(handle, pe, 24, size, signal),
    count = header.readUInt16LE(6),
    optionalSize = header.readUInt16LE(20);
  if (
    header.readUInt32LE(0) !== 0x4550 ||
    header.readUInt16LE(4) !== 0x8664 ||
    count < 1 ||
    count > 64 ||
    optionalSize < 112 ||
    optionalSize > 4096
  )
    fail('pe-format');
  const optional = await readAt(handle, pe + 24, optionalSize, size, signal);
  if (optional.readUInt16LE(0) !== 0x20b) fail('pe-format');
  const directories = optional.readUInt32LE(108),
    imageBase = Number(optional.readBigUInt64LE(24)),
    headersSize = optional.readUInt32LE(60);
  if (!Number.isSafeInteger(imageBase) || directories > 64 || 112 + directories * 8 > optionalSize)
    fail('pe-format');
  const tableEnd = pe + 24 + optionalSize + count * 40;
  if (headersSize < tableEnd || headersSize > size) fail('pe-bounds');
  const table = await readAt(handle, pe + 24 + optionalSize, count * 40, size, signal);
  const sections = Array.from({ length: count }, (_, i) => ({
    address: table.readUInt32LE(i * 40 + 12),
    size: table.readUInt32LE(i * 40 + 16),
    raw: table.readUInt32LE(i * 40 + 20),
  }));
  for (const section of sections)
    if (
      section.size &&
      (section.raw < tableEnd ||
        section.raw + section.size > size ||
        section.address < headersSize ||
        section.address + section.size > 0x1_0000_0000)
    )
      fail('pe-section');
  const offset = (rva: number, n: number) => {
    if (!Number.isSafeInteger(rva) || rva < 0 || rva + n > 0x1_0000_0000) fail('pe-address');
    const matches = sections.filter(
      (section) => rva >= section.address && rva + n <= section.address + section.size,
    );
    if (rva + n <= headersSize) matches.push({ address: 0, raw: 0, size: headersSize });
    if (matches.length !== 1) fail('pe-section');
    return {
      at: matches[0].raw + rva - matches[0].address,
      available: matches[0].address + matches[0].size - rva,
    };
  };
  const names = new Set<string>();
  for (const [index, stride, nameOffset] of [
    [1, 20, 12],
    [13, 32, 4],
  ] as const) {
    if (directories <= index) continue;
    const rva = optional.readUInt32LE(112 + index * 8),
      bytes = optional.readUInt32LE(116 + index * 8);
    if (!rva && !bytes) continue;
    if (!rva || bytes < stride || bytes > 1024 * 1024) fail('pe-import-table');
    let ended = false;
    for (let i = 0; i < Math.min(512, Math.floor(bytes / stride)); i++) {
      const entry = await readAt(handle, offset(rva + i * stride, stride).at, stride, size, signal);
      if (entry.every((byte) => byte === 0)) {
        ended = true;
        break;
      }
      const flags = index === 13 ? entry.readUInt32LE(0) : 1;
      if (flags !== 0 && flags !== 1) fail('pe-delay-address');
      const value = entry.readUInt32LE(nameOffset),
        nameRva = flags ? value : value - imageBase;
      const location = offset(nameRva, 1),
        nameBytes = await readAt(
          handle,
          location.at,
          Math.min(129, location.available),
          size,
          signal,
        ),
        end = nameBytes.indexOf(0);
      if (end < 1 || end > 128 || nameBytes.subarray(0, end).some((byte) => byte > 127))
        fail('pe-import-name');
      const name = nameBytes.toString('ascii', 0, end).toLowerCase();
      if (!/^[a-z0-9][a-z0-9_.-]*\.(?:dll|drv|cpl)$/.test(name)) fail('pe-import-name');
      names.add(name);
    }
    if (!ended) fail('pe-import-bound');
  }
  return [...names];
}
async function hashFile(
  reference: string,
  parent: string,
  signal?: AbortSignal,
  expected?: Stats,
  owned = false,
  copy?: string,
) {
  const input = await openFile(reference, parent, signal, expected, owned);
  let output: FileHandle | undefined;
  try {
    if (copy) output = await fs.open(copy, 'wx', 0o600);
    const hash = createHash('sha256'),
      buffer = Buffer.alloc(CHUNK);
    let position = 0;
    while (position < input.stat.size) {
      check(signal);
      const { bytesRead } = await input.handle.read(
        buffer,
        0,
        Math.min(CHUNK, input.stat.size - position),
        position,
      );
      if (!bytesRead) fail('source-changed');
      hash.update(buffer.subarray(0, bytesRead));
      if (output)
        for (let offset = 0; offset < bytesRead; ) {
          check(signal);
          const written = await output.write(buffer, offset, bytesRead - offset, position + offset);
          if (!written.bytesWritten) fail('copy-incomplete');
          offset += written.bytesWritten;
        }
      position += bytesRead;
    }
    await input.verify();
    return { stat: input.stat, canonical: input.canonical, digest: hash.digest('hex') };
  } finally {
    try {
      await output?.close();
    } finally {
      await input.handle.close();
    }
  }
}

/** The profile owner alone disposes this fresh copy after native Job/ACL
 * restoration. No source ACL changes, PATH search, independent cleanup or cache. */
export async function prepareAgyMcpRuntime(
  sourceExecutable: string,
  home: string,
  signal?: AbortSignal,
  attestor?: AgyMcpRuntimeAttestor,
  initialize?: AgyMcpRuntimeInitializer,
): Promise<AgyMcpRuntime> {
  check(signal);
  const started = Date.now();
  try {
    if (process.platform === 'win32' && !attestor) fail('attributes-unavailable');
    if (process.platform === 'win32' && !initialize) fail('initializer-unavailable');
    if (
      !path.isAbsolute(sourceExecutable) ||
      !path.isAbsolute(home) ||
      sourceExecutable.length > 1024 ||
      home.length > 1000 ||
      path.extname(sourceExecutable).toLowerCase() !== '.exe'
    )
      fail('source-invalid');
    sourceExecutable = path.resolve(sourceExecutable);
    home = path.resolve(home);
    const parent = path.dirname(sourceExecutable),
      bridge = path.join(home, 'bridge'),
      directory = path.join(bridge, 'runtime');
    const dirs = new Set([parent, home, bridge, directory]);
    const attest = async (
      paths: readonly string[],
      absent: ReadonlySet<string>,
      current?: AbortSignal,
    ) => {
      check(current);
      if (!attestor) return;
      if (paths.some((value) => value.length > 1024)) fail('path-limit');
      for (let start = 0; start < paths.length; start += 48) {
        check(current);
        const batch = Object.freeze(paths.slice(start, start + 48)),
          result = await attestor(batch, current);
        check(current);
        if (!Array.isArray(result) || result.length !== batch.length) fail('attributes-invalid');
        for (let i = 0; i < result.length; i++) {
          if (!result[i] || typeof result[i] !== 'object') fail('attributes-invalid');
          const { attributes, error } = result[i];
          if (
            !Number.isInteger(attributes) ||
            attributes < 0 ||
            attributes > 0xffffffff ||
            !Number.isInteger(error) ||
            error < 0 ||
            error > 0xffffffff
          )
            fail('attributes-invalid');
          if (absent.has(batch[i])) {
            if (attributes !== 0xffffffff || ![2, 3].includes(error)) fail('source-changed');
            continue;
          }
          if (error || attributes === 0xffffffff) fail('attributes-unverified');
          if (attributes & 0x400) fail('reparse');
          if (Boolean(attributes & 0x10) !== dirs.has(batch[i])) fail('attributes-type');
        }
      }
    };
    await attest([parent, home, bridge, sourceExecutable], new Set(), signal);
    const sourceParent = await directoryWitness(parent),
      originalHome = await directoryWitness(home),
      originalBridge = await directoryWitness(bridge);
    if (await optionalStat(directory)) fail('owned-existing');
    check(signal);
    let creation: Readonly<AgyMcpRuntimeCreation> | undefined;
    try {
      if (initialize) creation = await initialize(directory, signal);
      else await fs.mkdir(directory, { mode: 0o700 }); // Non-Windows only; Windows has no ordinary-mkdir fallback.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('owned-existing');
      throw error;
    }
    check(signal);
    const decimal = (value: unknown): value is string =>
      typeof value === 'string' &&
      /^(?:0|[1-9][0-9]{0,19})$/.test(value) &&
      BigInt(value) <= 0xffffffffffffffffn;
    if (
      initialize &&
      (!creation ||
        creation.created !== true ||
        typeof creation.directory !== 'string' ||
        !path.isAbsolute(creation.directory) ||
        !samePath(creation.directory, await fs.realpath(directory)) ||
        !decimal(creation.dev) ||
        !decimal(creation.ino) ||
        creation.ino === '0')
    )
      fail('creation-unverified');
    const originalDirectory = await directoryWitness(directory);
    if (
      creation &&
      (creation.dev !== originalDirectory.dev.toString() ||
        creation.ino !== originalDirectory.ino.toString())
    )
      fail('creation-identity');
    await assertDirectory(parent, sourceParent);
    await assertDirectory(home, originalHome);
    await assertDirectory(bridge, originalBridge);
    await attest([directory], new Set(), signal);
    if ((await fs.readdir(directory)).length !== 0) fail('creation-not-empty');
    check(signal);
    const plan: { name: string; reference: string; canonical: string; source: Stats }[] = [],
      pending = [path.basename(sourceExecutable)],
      processed = new Set<string>(),
      absent = new Set<string>();
    let copiedBytes = 0;
    while (pending.length) {
      check(signal);
      const name = pending.shift()!,
        lower = name.toLowerCase();
      if (processed.has(lower)) continue;
      processed.add(lower);
      if (plan.length >= MAX_FILES) fail('closure-limit');
      const reference = path.join(parent, name);
      await attest([reference], new Set(), signal);
      const input = await openFile(reference, parent, signal);
      try {
        copiedBytes += input.stat.size;
        if (copiedBytes > MAX_TOTAL) fail('closure-limit');
        if (!plan.length || lower.endsWith('.dll'))
          for (const dependency of await imports(input.handle, input.stat.size, signal)) {
            const info = await optionalStat(path.join(parent, dependency));
            if (!info) {
              if (LOCAL_DLLS.has(dependency)) fail('missing-local-dependency');
              absent.add(dependency);
              if (absent.size > MAX_ABSENT) fail('closure-limit');
            } else {
              if (!LOCAL_DLLS.has(dependency)) fail('unqualified-local-dependency');
              pending.push(dependency);
            }
          }
        await input.verify();
        plan.push({ name, reference, canonical: input.canonical, source: input.stat });
      } finally {
        await input.handle.close();
      }
      if (plan.length === 1)
        for (const name of NODE_DATA) {
          if (await optionalStat(path.join(parent, name))) pending.push(name);
          else absent.add(name);
        }
      if (absent.size > MAX_ABSENT) fail('closure-limit');
    }
    await attest(
      [
        ...dirs,
        ...plan.map((item) => item.reference),
        ...[...absent].map((name) => path.join(parent, name)),
      ],
      new Set([...absent].map((name) => path.join(parent, name))),
      signal,
    );
    const witnesses: Witness[] = [];
    for (const item of plan) {
      const copy = path.join(directory, witnesses.length ? item.name : 'closure-runtime.exe');
      const source = await hashFile(item.reference, parent, signal, item.source, false, copy),
        owned = await hashFile(copy, directory, signal);
      if (owned.digest !== source.digest || owned.stat.size !== source.stat.size)
        fail('owned-changed');
      witnesses.push({
        reference: item.reference,
        canonical: item.canonical,
        source: item.source,
        copy,
        owned: owned.stat,
        digest: source.digest,
      });
    }
    const markerFile = path.join(directory, 'marker.json'),
      marker = JSON.stringify({ pid: process.pid, marker: randomUUID() });
    await fs.writeFile(markerFile, marker, { flag: 'wx', mode: 0o600 });
    const markerWitness = await hashFile(markerFile, directory, signal);
    const inventory = new Set([
      ...witnesses.map((item) => path.basename(item.copy)),
      'marker.json',
    ]);
    const absentPaths = new Set([...absent].map((name) => path.join(parent, name)));
    const allPaths = Object.freeze([
      ...dirs,
      ...witnesses.flatMap((item) => [item.reference, item.copy]),
      markerFile,
      ...absentPaths,
    ]);
    let pendingCheck = Promise.resolve(),
      invalid: unknown;
    const assertInventory = async () => {
      const entries = await fs.readdir(directory, { withFileTypes: true });
      if (
        entries.length !== inventory.size ||
        entries.some(
          (entry) => !inventory.has(entry.name) || !entry.isFile() || entry.isSymbolicLink(),
        )
      )
        fail('owned-inventory');
    };
    const runtime: AgyMcpRuntime = Object.freeze({
      [capability]: true as const,
      executable: witnesses[0].copy,
      directory,
      sourceExecutable,
      executableDigest: witnesses[0].digest,
      copiedBytes,
      copyDurationMs: Date.now() - started,
      files: Object.freeze(
        witnesses.map((item) =>
          Object.freeze({
            name: path.basename(item.copy),
            source: item.reference,
            size: item.source.size,
            sha256: item.digest,
          }),
        ),
      ),
      assertCurrent(extra?: AbortSignal): Promise<void> {
        const current = pendingCheck
          .then(async () => {
            if (invalid) throw invalid;
            check(extra);
            const checked = extra;
            await assertDirectory(parent, sourceParent);
            await assertDirectory(home, originalHome);
            await assertDirectory(bridge, originalBridge);
            await assertDirectory(directory, originalDirectory);
            await assertInventory();
            await attest(allPaths, absentPaths, checked);
            for (const name of absentPaths) if (await optionalStat(name)) fail('source-changed');
            for (const item of witnesses) {
              const source = await hashFile(item.reference, parent, checked, item.source),
                owned = await hashFile(item.copy, directory, checked, item.owned, true);
              if (!samePath(source.canonical, item.canonical) || source.digest !== item.digest)
                fail('source-changed');
              if (owned.digest !== item.digest) fail('owned-changed');
            }
            if (
              (await hashFile(markerFile, directory, checked, markerWitness.stat, true)).digest !==
              markerWitness.digest
            )
              fail('owned-changed');
            await attest(allPaths, absentPaths, checked);
            await assertInventory();
            check(checked);
          })
          .catch((error) => {
            invalid ??=
              extra?.aborted || error instanceof RuntimeError
                ? error
                : new RuntimeError('filesystem-unverified');
            throw invalid;
          });
        pendingCheck = current.catch(() => undefined);
        return current;
      },
    });
    await runtime.assertCurrent(signal);
    return runtime;
  } catch (error) {
    check(signal);
    if (error instanceof RuntimeError) throw error;
    return fail('filesystem-unverified');
  }
}
