import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prepareAgyMcpRuntime,
  type AgyMcpRuntimeAttestor,
  type AgyMcpRuntimeInitializer,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityMcpRuntime';
import { rmBestEffort } from './piDurable/piDurableFixture';

const roots: string[] = [],
  links: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const link of links.splice(0)) await fs.unlink(link);
  for (const root of roots.splice(0)) rmBestEffort(root);
});
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// Explicit filesystem-only creator double. No protected Windows DACL/ACL proof.
const initialize: AgyMcpRuntimeInitializer = async (directory, signal) => {
  if (signal?.aborted) throw signal.reason;
  await fs.mkdir(directory, { mode: 0o700 });
  const stat = await fs.lstat(directory, { bigint: true });
  return {
    created: true,
    directory: await fs.realpath(directory),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
  };
};

// Synthetic PE files are parser fixtures, never executed or called a runnable image.
function pe(direct: string[] = ['kernel32.dll'], delay: string[] = [], vaDelay = false) {
  const bytes = Buffer.alloc(4096),
    nt = 0x80,
    optional = nt + 24,
    section = optional + 240;
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(nt, 0x3c);
  bytes.writeUInt32LE(0x4550, nt);
  bytes.writeUInt16LE(0x8664, nt + 4);
  bytes.writeUInt16LE(1, nt + 6);
  bytes.writeUInt16LE(240, nt + 20);
  bytes.writeUInt16LE(0x20b, optional);
  bytes.writeBigUInt64LE(0x10000000n, optional + 24);
  bytes.writeUInt32LE(0x200, optional + 60);
  bytes.writeUInt32LE(16, optional + 108);
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(0xe00, section + 16);
  bytes.writeUInt32LE(0x200, section + 20);
  let name = 0x900;
  for (const [names, index, at, stride, nameOffset] of [
    [direct, 1, 0x300, 20, 12],
    [delay, 13, 0x500, 32, 4],
  ] as const) {
    if (!names.length) continue;
    bytes.writeUInt32LE(at + 0xe00, optional + 112 + index * 8);
    bytes.writeUInt32LE((names.length + 1) * stride, optional + 116 + index * 8);
    names.forEach((value, i) => {
      if (index === 13) bytes.writeUInt32LE(vaDelay ? 0 : 1, at + i * stride);
      bytes.writeUInt32LE(
        name + 0xe00 + (index === 13 && vaDelay ? 0x10000000 : 0),
        at + i * stride + nameOffset,
      );
      bytes.write(value + '\0', name, 'ascii');
      name += Buffer.byteLength(value) + 1;
    });
  }
  return bytes;
}

// Explicit closed-input test double only. This is NOT native OS reparse proof.
function attestation() {
  const calls: readonly string[][] = [];
  const inspect: AgyMcpRuntimeAttestor = async (paths, signal) => {
    if (signal?.aborted) throw signal.reason;
    (calls as string[][]).push([...paths]);
    return Promise.all(
      paths.map(async (file) => {
        try {
          const stat = await fs.lstat(file);
          return {
            attributes: (stat.isDirectory() ? 0x10 : 0x80) | (stat.isSymbolicLink() ? 0x400 : 0),
            error: 0,
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            return { attributes: 0xffffffff, error: 2 };
          throw error;
        }
      }),
    );
  };
  return { inspect, calls };
}
async function fixture(image = pe()) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'owned-mcp-runtime-'));
  roots.push(root);
  const app = path.join(root, 'application 中文 space'),
    home = path.join(root, 'profile'),
    executable = path.join(app, 'owned-app.exe');
  await fs.mkdir(app);
  await fs.mkdir(path.join(home, 'bridge'), { recursive: true });
  await fs.writeFile(executable, image);
  const proof = attestation();
  return {
    root,
    app,
    home,
    executable,
    proof,
    prepare: () => prepareAgyMcpRuntime(executable, home, undefined, proof.inspect, initialize),
  };
}

describe('owned runtime copy/witness leaf; no restricted execution qualification', () => {
  it.each([false, true])(
    'copies exact direct/delay closure and optional Node data with VA-delay=%s',
    async (va) => {
      const f = await fixture(pe(['kernel32.dll', 'ffmpeg.dll'], ['libegl.dll'], va));
      await fs.writeFile(path.join(f.app, 'ffmpeg.dll'), pe(['libegl.dll']));
      await fs.writeFile(path.join(f.app, 'libegl.dll'), pe());
      await fs.writeFile(path.join(f.app, 'icudtl.dat'), 'Owned ICU fixture');
      const runtime = await f.prepare();
      expect(runtime.directory).toBe(path.join(f.home, 'bridge', 'runtime'));
      expect(path.basename(runtime.executable)).toBe('closure-runtime.exe');
      expect((await fs.readdir(runtime.directory)).sort()).toEqual([
        'closure-runtime.exe',
        'ffmpeg.dll',
        'icudtl.dat',
        'libegl.dll',
        'marker.json',
      ]);
      for (const file of runtime.files) {
        const original = await fs.readFile(file.source),
          owned = await fs.readFile(path.join(runtime.directory, file.name));
        expect(owned).toEqual(original);
        expect(file.sha256).toBe(sha(original));
        expect(file.size).toBe(original.length);
      }
      expect(runtime.executableDigest).toBe(runtime.files[0].sha256);
      expect(runtime.copiedBytes).toBe(runtime.files.reduce((sum, file) => sum + file.size, 0));
      expect(
        JSON.parse(await fs.readFile(path.join(runtime.directory, 'marker.json'), 'utf8')),
      ).toMatchObject({ pid: process.pid, marker: expect.any(String) });
      expect(Object.isFrozen(runtime.files)).toBe(true);
      expect(runtime.files.every(Object.isFrozen)).toBe(true);
      await runtime.assertCurrent();
      expect(f.proof.calls.every((batch) => batch.length <= 48)).toBe(true);
    },
  );
  it.each(['extra.dll', 'extra.txt', 'directory', 'delete', 'marker'])(
    'rejects an exact flat inventory violation: %s',
    async (kind) => {
      const f = await fixture(),
        runtime = await f.prepare();
      if (kind === 'directory') await fs.mkdir(path.join(runtime.directory, 'unexpected'));
      else if (kind === 'delete') await fs.unlink(runtime.executable);
      else if (kind === 'marker')
        await fs.writeFile(path.join(runtime.directory, 'marker.json'), '{"pid":0}');
      else await fs.writeFile(path.join(runtime.directory, kind), 'Unexpected added file');
      await expect(runtime.assertCurrent()).rejects.toThrow(/owned-/);
    },
  );
  it.each(['source', 'owned'])(
    'rejects %s mutation, including a later restoration attempt',
    async (kind) => {
      const f = await fixture(),
        runtime = await f.prepare(),
        target = kind === 'source' ? f.executable : runtime.executable;
      const original = await fs.readFile(target);
      await fs.writeFile(target, Buffer.from(original).fill(7, original.length - 4));
      await expect(runtime.assertCurrent()).rejects.toThrow(new RegExp(kind + '-changed'));
      await fs.writeFile(target, original);
      await expect(runtime.assertCurrent()).rejects.toThrow(new RegExp(kind + '-changed'));
    },
  );
  it.each(['source', 'owned'])('rejects equal-byte %s identity replacement', async (kind) => {
    const f = await fixture(),
      runtime = await f.prepare(),
      target = kind === 'source' ? f.executable : runtime.executable;
    const bytes = await fs.readFile(target);
    await fs.rename(target, path.join(f.root, 'original-image'));
    await fs.writeFile(target, bytes);
    await expect(runtime.assertCurrent()).rejects.toThrow(new RegExp(kind + '-changed'));
  });
  it('preserves the original directory reference rather than adopting an equal replacement', async () => {
    const f = await fixture(),
      runtime = await f.prepare(),
      original = await fs.readFile(f.executable);
    await fs.rename(f.app, path.join(f.root, 'previous-app'));
    await fs.mkdir(f.app);
    await fs.writeFile(f.executable, original);
    await expect(runtime.assertCurrent()).rejects.toThrow('directory-changed');
  });
  it('rejects an actual directory junction and never follows it for cleanup', async () => {
    const f = await fixture(),
      alias = path.join(f.root, 'alias');
    await fs.symlink(f.app, alias, 'junction');
    links.push(alias);
    await expect(
      prepareAgyMcpRuntime(
        path.join(alias, 'owned-app.exe'),
        f.home,
        undefined,
        f.proof.inspect,
        initialize,
      ),
    ).rejects.toThrow(/reparse|directory-invalid/);
  });
  // 2026-10-20 依赖现代化（check 补位）：Node 24 realpath 对 8.3 短名做展开——变改后的
  // intake（canonical/parent realpath + 每级 lstat 链）必须接受同一无链接 app 的短拼写
  // 引用（canonical 面收敛到长名，identity 走 dev/ino）。前提是卷为新目录分配 8dot3
  // 短名：未启用的卷上（dir /x 短名列空，如本机当前 Temp）测试按前提缺席显式 skip，
  // 不伪造通过；确定性的短名展开接受语义由 codexAuthentication 虚拟用例覆盖。
  it('accepts a Windows 8.3 short-spelled reference to the same link-free app', async (ctx) => {
    if (process.platform !== 'win32')
      return ctx.skip('8.3 short names are a Windows-only filesystem spelling');
    const f = await fixture();
    const shortExe = await new Promise<string>((resolve, reject) => {
      // windowsVerbatimArguments：内嵌引号按原样进 cmd 命令行（node 默认转义会注入
      // 字面 \" 垃圾）；latin1 逐字节取回，防 OEM 代码页长名组件被 UTF-8 误解码。
      execFile(
        'cmd.exe',
        ['/d', '/c', `for %I in ("${f.executable}") do @echo %~sI`],
        { windowsVerbatimArguments: true, encoding: 'latin1' },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())),
      );
    });
    const lastSegment = shortExe.split(/[\\/]/).pop() ?? '';
    if (
      !/^[\x21-\x7e]+$/.test(shortExe) ||
      shortExe === f.executable ||
      !/~\d/i.test(lastSegment)
    ) {
      return ctx.skip(
        `8dot3 name generation unavailable for the fixture executable (volume policy): ${shortExe}`,
      );
    }
    const runtime = await prepareAgyMcpRuntime(
      shortExe,
      f.home,
      undefined,
      f.proof.inspect,
      initialize,
    );
    await runtime.assertCurrent();
  });
  // 2026-10-20 依赖现代化（check 补位·既有祖先变体，root finding）：本机 Temp 原始拼写
  // 自带遗留 8dot3 祖先（C:\Users\TESTUS~1\…→testuser）——无需新短名分配即有真实不同
  // 拼写。取回全程 fs.realpath（Unicode 安全，无 cmd/OEM 解码），先独立 canonical/字节
  // 身份核对（备择拼写 realpath 幂等到同一 canonical、sha256 与创建侧同源），再以备择
  // 拼写过真实 intake 并保 identity/currentness。本轮无既有别名可用（tmpdir 已 canonical）
  // 才 skip；上一用例的新短名分配变体在启用 8dot3 的卷上互补。
  it('accepts a genuinely different existing-ancestor spelling of the same owned app', async (ctx) => {
    if (process.platform !== 'win32')
      return ctx.skip('realpath alternate-spelling expansion is exercised on win32');
    const f = await fixture();
    const image = await fs.readFile(f.executable);
    const canonicalExe = await fs.realpath(f.executable);
    if (canonicalExe === f.executable) {
      return ctx.skip(
        `no alternate existing spelling for this run's fixture (tmpdir already canonical): ${f.executable}`,
      );
    }
    expect(await fs.realpath(canonicalExe)).toBe(canonicalExe);
    expect(sha(await fs.readFile(canonicalExe))).toBe(sha(image));
    const runtime = await prepareAgyMcpRuntime(
      canonicalExe,
      f.home,
      undefined,
      f.proof.inspect,
      initialize,
    );
    await runtime.assertCurrent();
  });
  it('rejects owned file hard links', async () => {
    const f = await fixture(),
      runtime = await f.prepare();
    await fs.link(runtime.executable, path.join(f.root, 'other-link'));
    await expect(runtime.assertCurrent()).rejects.toThrow('owned-invalid');
  });
  it('refuses a foreign pre-existing runtime without removing or adopting it', async () => {
    const f = await fixture(),
      directory = path.join(f.home, 'bridge/runtime');
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'foreign'), 'Keep');
    await expect(f.prepare()).rejects.toThrow('owned-existing');
    expect(await fs.readFile(path.join(directory, 'foreign'), 'utf8')).toBe('Keep');
  });
  it('keeps two fresh owned homes independent', async () => {
    const f = await fixture(),
      other = path.join(f.root, 'other-profile');
    await fs.mkdir(path.join(other, 'bridge'), { recursive: true });
    const a = await f.prepare(),
      b = await prepareAgyMcpRuntime(f.executable, other, undefined, f.proof.inspect, initialize);
    await fs.writeFile(path.join(a.directory, 'new.dll'), 'Extra');
    await expect(a.assertCurrent()).rejects.toThrow('owned-inventory');
    await expect(b.assertCurrent()).resolves.toBeUndefined();
    expect(a.executable).not.toBe(b.executable);
  });
  it.each(['missing', 'unknown'])(
    'refuses an unresolved or unqualified app-local dependency: %s',
    async (kind) => {
      const name = kind === 'missing' ? 'ffmpeg.dll' : 'foreign.dll',
        f = await fixture(pe([name]));
      if (kind === 'unknown') await fs.writeFile(path.join(f.app, name), pe());
      await expect(f.prepare()).rejects.toThrow(
        kind === 'missing' ? 'missing-local-dependency' : 'unqualified-local-dependency',
      );
      expect(await fs.readdir(path.join(f.home, 'bridge/runtime'))).toEqual([]);
    },
  );
  it('tracks absent OS import/data names and rejects their later app-local appearance', async () => {
    const f = await fixture(),
      runtime = await f.prepare();
    await fs.writeFile(path.join(f.app, 'kernel32.dll'), pe());
    await expect(runtime.assertCurrent()).rejects.toThrow('source-changed');
  });
  it.each(['truncated', 'rva', 'name', 'no-terminator'])(
    'refuses malformed PE input: %s',
    async (kind) => {
      const image = pe();
      if (kind === 'rva') image.writeUInt32LE(0xfffffff0, 0x300 + 12);
      if (kind === 'name') image[0x900] = 0xff;
      if (kind === 'no-terminator') image.writeUInt32LE(20, 0x98 + 116 + 8);
      const f = await fixture(kind === 'truncated' ? image.subarray(0, 65) : image);
      await expect(f.prepare()).rejects.toThrow(/pe-/);
    },
  );
  it('rejects oversized file metadata before reading/copying it', async () => {
    const f = await fixture(),
      handle = await fs.open(f.executable, 'r+');
    try {
      await handle.truncate(512 * 1024 * 1024 + 1);
    } finally {
      await handle.close();
    }
    await expect(f.prepare()).rejects.toThrow('source-invalid');
    expect(await fs.readdir(path.join(f.home, 'bridge/runtime'))).toEqual([]);
  });
  it('checks aggregate bytes before copying any large data file', async () => {
    const f = await fixture();
    for (const name of ['icudtl.dat', 'v8_context_snapshot.bin']) {
      const handle = await fs.open(path.join(f.app, name), 'wx');
      try {
        await handle.truncate(192 * 1024 * 1024);
      } finally {
        await handle.close();
      }
    }
    await expect(f.prepare()).rejects.toThrow('closure-limit');
    expect(await fs.readdir(path.join(f.home, 'bridge/runtime'))).toEqual([]);
  });
  it('batches the fixed witness/absence list without dropping entries over48', async () => {
    const f = await fixture(pe(Array.from({ length: 60 }, (_, i) => 'system' + i + '.dll'))),
      runtime = await f.prepare();
    expect(f.proof.calls.some((batch) => batch.length === 48)).toBe(true);
    await fs.writeFile(path.join(f.app, 'system59.dll'), pe());
    await expect(runtime.assertCurrent()).rejects.toThrow('source-changed');
  });
  it('requires a Windows native attestor and rejects non-symlink reparse/error/ordinal lies from explicit doubles', async () => {
    const f = await fixture();
    if (process.platform === 'win32')
      await expect(prepareAgyMcpRuntime(f.executable, f.home)).rejects.toThrow(
        'attributes-unavailable',
      );
    for (const answer of [
      [],
      [{ attributes: 0x400, error: 0 }],
      [{ attributes: 0xffffffff, error: 5 }],
      [{ attributes: 0xffffffff, error: 2 }],
    ]) {
      await expect(
        prepareAgyMcpRuntime(
          f.executable,
          f.home,
          undefined,
          async (paths) => (answer.length ? paths.map(() => answer[0]) : []),
          initialize,
        ),
      ).rejects.toThrow(/attributes-|reparse/);
    }
  });
  it('rejects a non-symlink regular file tagged as reparse by the explicit attestor double', async () => {
    const f = await fixture(),
      tag = { path: undefined as string | undefined };
    const runtime = await prepareAgyMcpRuntime(
      f.executable,
      f.home,
      undefined,
      async (paths, signal) => {
        const result = await f.proof.inspect(paths, signal);
        return result.map((item, i) =>
          paths[i] === tag.path ? { attributes: item.attributes | 0x400, error: 0 } : item,
        );
      },
      initialize,
    );
    tag.path = runtime.executable;
    expect((await fs.lstat(tag.path)).isSymbolicLink()).toBe(false);
    await expect(runtime.assertCurrent()).rejects.toThrow('reparse');
  });
  it('honors initial cancellation without creating a runtime', async () => {
    const f = await fixture(),
      abort = new AbortController();
    abort.abort(new DOMException('Owned cancel', 'AbortError'));
    await expect(
      prepareAgyMcpRuntime(f.executable, f.home, abort.signal, f.proof.inspect, initialize),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.proof.calls).toEqual([]);
    await expect(fs.lstat(path.join(f.home, 'bridge/runtime'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
  it('accepts bounded standard .cpl imports only while no app-local replacement exists', async () => {
    const f = await fixture(pe([], ['bthprops.cpl'])),
      runtime = await f.prepare();
    await runtime.assertCurrent();
    await fs.writeFile(path.join(f.app, 'bthprops.cpl'), pe());
    await expect(runtime.assertCurrent()).rejects.toThrow('source-changed');
  });
  it('keeps the retained source guard independent of a successful old query signal', async () => {
    const f = await fixture(),
      old = new AbortController();
    const runtime = await prepareAgyMcpRuntime(
      f.executable,
      f.home,
      old.signal,
      f.proof.inspect,
      initialize,
    );
    old.abort(new DOMException('Finished physical query', 'AbortError'));
    await expect(runtime.assertCurrent()).resolves.toBeUndefined();
    const current = new AbortController();
    current.abort(new DOMException('Current release cancelled', 'AbortError'));
    await expect(runtime.assertCurrent(current.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(runtime.assertCurrent()).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('closes every source/output handle on mid-copy cancellation and leaves only its partial owned output for its profile owner', async () => {
    const image = Buffer.concat([pe(), Buffer.alloc(192 * 1024)]),
      f = await fixture(image),
      abort = new AbortController();
    const originalOpen = fs.open.bind(fs),
      closes: ReturnType<typeof vi.spyOn>[] = [];
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      closes.push(vi.spyOn(handle, 'close'));
      if (args[1] === 'wx') {
        const write = handle.write.bind(handle);
        handle.write = (async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const result = await write(buffer, offset, length, position);
          abort.abort(new DOMException('Owned copy cancel', 'AbortError'));
          return result;
        }) as typeof handle.write;
      }
      return handle;
    });
    await expect(
      prepareAgyMcpRuntime(f.executable, f.home, abort.signal, f.proof.inspect, initialize),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(closes.length).toBeGreaterThan(1);
    expect(closes.every((close) => close.mock.calls.length === 1)).toBe(true);
    const partial = await fs.stat(path.join(f.home, 'bridge/runtime/closure-runtime.exe'));
    expect(partial.size).toBeGreaterThan(0);
    expect(partial.size).toBeLessThan(image.length);
    expect(await fs.readFile(f.executable)).toEqual(image);
  });
  it('handles real short output writes without truncating the owned image', async () => {
    const f = await fixture(),
      originalOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (args[1] === 'wx') {
        const write = handle.write.bind(handle);
        handle.write = ((buffer: Buffer, offset: number, length: number, position: number) =>
          write(buffer, offset, Math.min(length, 1024), position)) as typeof handle.write;
      }
      return handle;
    });
    const runtime = await f.prepare();
    expect(await fs.readFile(runtime.executable)).toEqual(await fs.readFile(f.executable));
  });
  it.skipIf(process.platform !== 'win32')(
    'copies the canonical actual Electron app closure once; fake attributes are not native launch/reparse proof',
    async () => {
      const f = await fixture(),
        runtime = await prepareAgyMcpRuntime(
          await fs.realpath(process.execPath),
          f.home,
          undefined,
          f.proof.inspect,
          initialize,
        );
      expect(runtime.copiedBytes).toBeGreaterThan(1024 * 1024);
      expect(runtime.executableDigest).toBe(runtime.files[0].sha256);
      await runtime.assertCurrent();
    },
    120_000,
  );
});

describe('pre-copy initializer integration; explicit doubles are not native ACL proof', () => {
  it('refuses a missing Windows initializer before any runtime is created or source opened', async () => {
    const f = await fixture(),
      opened = vi.spyOn(fs, 'open');
    if (process.platform === 'win32') {
      await expect(
        prepareAgyMcpRuntime(f.executable, f.home, undefined, f.proof.inspect),
      ).rejects.toThrow('initializer-unavailable');
      expect(f.proof.calls).toEqual([]);
      expect(opened).not.toHaveBeenCalled();
      await expect(fs.lstat(path.join(f.home, 'bridge/runtime'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  });
  it('requires successful empty-directory initialization before PE reads, copy writes or marker', async () => {
    const f = await fixture(),
      events: string[] = [],
      open = fs.open.bind(fs),
      abort = new AbortController();
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      expect(events[0]).toBe('initialized');
      return open(...args);
    });
    const create = vi.fn<AgyMcpRuntimeInitializer>(async (directory, signal) => {
      expect(signal).toBe(abort.signal);
      expect(directory).toBe(path.join(f.home, 'bridge/runtime'));
      await expect(fs.lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
      const proof = await initialize(directory, signal);
      expect(await fs.readdir(directory)).toEqual([]);
      events.push('initialized');
      return proof;
    });
    const runtime = await prepareAgyMcpRuntime(
      f.executable,
      f.home,
      abort.signal,
      f.proof.inspect,
      create,
    );
    expect(create).toHaveBeenCalledOnce();
    expect(await fs.readFile(runtime.executable)).toEqual(await fs.readFile(f.executable));
    expect((await fs.readdir(runtime.directory)).sort()).toEqual([
      'closure-runtime.exe',
      'marker.json',
    ]);
    abort.abort();
    await expect(runtime.assertCurrent()).resolves.toBeUndefined();
  });
  it.each([false, true])(
    'never invokes the creator for a foreign existing directory; nonempty=%s',
    async (nonempty) => {
      const f = await fixture(),
        directory = path.join(f.home, 'bridge/runtime');
      await fs.mkdir(directory);
      if (nonempty) await fs.writeFile(path.join(directory, 'foreign.dll'), 'Keep');
      const original = await fs.lstat(directory, { bigint: true }),
        create = vi.fn(initialize);
      await expect(
        prepareAgyMcpRuntime(f.executable, f.home, undefined, f.proof.inspect, create),
      ).rejects.toThrow('owned-existing');
      expect(create).not.toHaveBeenCalled();
      expect((await fs.lstat(directory, { bigint: true })).ino).toBe(original.ino);
      expect(await fs.readdir(directory)).toEqual(nonempty ? ['foreign.dll'] : []);
    },
  );
  it.each(['missing', 'created', 'path', 'overflow'])(
    'refuses an unproven creation receipt: %s',
    async (kind) => {
      const f = await fixture(),
        opened = vi.spyOn(fs, 'open');
      const create: AgyMcpRuntimeInitializer = async (directory, signal) => {
        const proof = await initialize(directory, signal);
        return (
          kind === 'missing'
            ? undefined
            : {
                ...proof,
                ...(kind === 'created' ? { created: false } : {}),
                ...(kind === 'path' ? { directory: path.join(f.root, 'foreign') } : {}),
                ...(kind === 'overflow' ? { ino: '18446744073709551616' } : {}),
              }
        ) as Awaited<ReturnType<AgyMcpRuntimeInitializer>>;
      };
      await expect(
        prepareAgyMcpRuntime(f.executable, f.home, undefined, f.proof.inspect, create),
      ).rejects.toThrow('creation-unverified');
      expect(opened).not.toHaveBeenCalled();
      expect(await fs.readdir(path.join(f.home, 'bridge/runtime'))).toEqual([]);
    },
  );
  it('refuses an equal empty directory replaced after the creation identity receipt', async () => {
    const f = await fixture(),
      opened = vi.spyOn(fs, 'open');
    const create: AgyMcpRuntimeInitializer = async (directory, signal) => {
      const proof = await initialize(directory, signal);
      await fs.rename(directory, path.join(f.root, 'initial-created-directory'));
      await fs.mkdir(directory);
      return proof;
    };
    await expect(
      prepareAgyMcpRuntime(f.executable, f.home, undefined, f.proof.inspect, create),
    ).rejects.toThrow('creation-identity');
    expect(opened).not.toHaveBeenCalled();
  });
  it('refuses a creator that replaced the captured home before making the new directory', async () => {
    const f = await fixture(),
      opened = vi.spyOn(fs, 'open');
    const create: AgyMcpRuntimeInitializer = async (directory, signal) => {
      await fs.rename(f.home, path.join(f.root, 'original-home'));
      await fs.mkdir(path.join(f.home, 'bridge'), { recursive: true });
      return initialize(directory, signal);
    };
    await expect(
      prepareAgyMcpRuntime(f.executable, f.home, undefined, f.proof.inspect, create),
    ).rejects.toThrow('directory-changed');
    expect(opened).not.toHaveBeenCalled();
  });
  it('refuses a nonempty creation receipt before copying while preserving the added DLL', async () => {
    const f = await fixture(),
      opened = vi.spyOn(fs, 'open');
    const create: AgyMcpRuntimeInitializer = async (directory, signal) => {
      const proof = await initialize(directory, signal);
      await fs.writeFile(path.join(directory, 'foreign.dll'), 'Untrusted');
      return proof;
    };
    await expect(
      prepareAgyMcpRuntime(f.executable, f.home, undefined, f.proof.inspect, create),
    ).rejects.toThrow('creation-not-empty');
    expect(opened).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(f.home, 'bridge/runtime'))).toEqual(['foreign.dll']);
  });
  it('does not let a creation receipt bypass native reparse attestation', async () => {
    const f = await fixture(),
      opened = vi.spyOn(fs, 'open'),
      directory = path.join(f.home, 'bridge/runtime');
    const attest: AgyMcpRuntimeAttestor = async (paths, signal) => {
      const results = await f.proof.inspect(paths, signal);
      return results.map((item, i) =>
        paths[i] === directory ? { ...item, attributes: item.attributes | 0x400 } : item,
      );
    };
    await expect(
      prepareAgyMcpRuntime(f.executable, f.home, undefined, attest, initialize),
    ).rejects.toThrow('reparse');
    expect(opened).not.toHaveBeenCalled();
    expect(await fs.readdir(directory)).toEqual([]);
  });
  it('stops after cancellation during initialization without code/marker writes or fallback', async () => {
    const f = await fixture(),
      opened = vi.spyOn(fs, 'open'),
      abort = new AbortController();
    const create: AgyMcpRuntimeInitializer = async (directory, signal) => {
      const proof = await initialize(directory, signal);
      abort.abort(new DOMException('Creation cancelled', 'AbortError'));
      return proof;
    };
    await expect(
      prepareAgyMcpRuntime(f.executable, f.home, abort.signal, f.proof.inspect, create),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(opened).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(f.home, 'bridge/runtime'))).toEqual([]);
  });
  it('retains a creator partial failure without retry, copying or leaf cleanup', async () => {
    const f = await fixture(),
      opened = vi.spyOn(fs, 'open');
    const create = vi.fn<AgyMcpRuntimeInitializer>(async (directory, signal) => {
      await initialize(directory, signal);
      throw new Error('Controlled creator failure');
    });
    await expect(
      prepareAgyMcpRuntime(f.executable, f.home, undefined, f.proof.inspect, create),
    ).rejects.toThrow('filesystem-unverified');
    expect(create).toHaveBeenCalledOnce();
    expect(opened).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(f.home, 'bridge/runtime'))).toEqual([]);
  });
});
