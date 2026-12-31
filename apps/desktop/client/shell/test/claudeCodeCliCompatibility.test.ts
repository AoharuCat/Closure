import { afterEach, describe, expect, it, vi } from 'vitest';
import * as nodeFs from 'node:fs';
import { lstat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { qualifyClaudeCompatibility } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/compatibility';
import type { ClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { probeClaudeCompatibility } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/compatibilityProbe';
import { createPackageWithOptions } from '@electron/asar';

const virtual = vi.hoisted(() => ({
  files: new Map<string, string>(),
  physicalOnly: new Set<string>(),
  inode: 1000,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      if (typeof args[0] === 'string' && virtual.physicalOnly.has(args[0]))
        throw new Error('Invalid package: ordinary ASAR directory');
      if (typeof args[0] === 'string') args[0] = virtual.files.get(args[0]) ?? args[0];
      return actual.createReadStream(...args);
    },
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: vi.fn(async (...args: Parameters<typeof actual.lstat>) => {
      if (typeof args[0] === 'string' && virtual.physicalOnly.has(args[0]))
        throw new Error('Invalid package: ordinary ASAR directory');
      const backing = typeof args[0] === 'string' ? virtual.files.get(args[0]) : undefined;
      if (!backing) return actual.lstat(...args);
      const stat = Object.create(await actual.lstat(backing));
      Object.defineProperty(stat, 'ino', { value: ++virtual.inode });
      return stat;
    }),
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      if (typeof args[0] === 'string' && virtual.physicalOnly.has(args[0]))
        throw new Error('Invalid package: ordinary ASAR directory');
      return typeof args[0] === 'string' && virtual.files.has(args[0])
        ? args[0]
        : actual.realpath(...args);
    },
  };
});

vi.mock('@closure/pi-runtime-host/runtime/cliBridge/claudeCode/compatibilityProbe', () => ({
  probeClaudeCompatibility: vi.fn(async () => undefined),
}));
const roots: string[] = [];
// These fixtures own physical archives/directories, including their teardown.
const physical = process.versions.electron
  ? (createRequire(import.meta.url)('original-fs') as typeof nodeFs)
  : nodeFs;
const { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } = physical.promises;
afterEach(async () => {
  virtual.files.clear();
  virtual.physicalOnly.clear();
  vi.mocked(lstat).mockClear();
  vi.mocked(probeClaudeCompatibility).mockReset().mockResolvedValue(undefined);
  for (const root of roots.splice(0)) {
    if (
      path.dirname(root) !== tmpdir() ||
      !path.basename(root).startsWith('closure-compat-source-')
    )
      throw new Error('fixture-ownership');
    await rm(root, { recursive: true, force: true });
  }
});
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'closure-compat-source-'));
  roots.push(root);
  const files = ['cli.exe', 'sdk.mjs', 'package.json'].map((name) => path.join(root, name));
  await Promise.all(files.map((file, index) => writeFile(file, 'owned artifact ' + index)));
  const sdk = {
    query: () => undefined,
    resolveSettings: () => undefined,
    createSdkMcpServer: () => undefined,
    CallToolRequestSchema: {},
    ListToolsRequestSchema: {},
    closureSdkArtifacts: () => files.slice(1),
  } as unknown as ClaudeSdk;
  return {
    files,
    sdk,
    qualify: (signal = new AbortController().signal) =>
      qualifyClaudeCompatibility(files[0], sdk, signal),
  };
}
async function virtualArchive(basename = 'app.asar', unpacked = false) {
  const f = await fixture();
  const root = path.dirname(f.files[0]);
  const source = path.join(root, 'source');
  await mkdir(source);
  await writeFile(path.join(source, 'sdk.mjs'), 'owned artifact 1');
  await writeFile(path.join(source, 'package.json'), 'owned artifact 2');
  const archive = path.join(root, basename);
  await mkdir(path.dirname(archive), { recursive: true });
  await createPackageWithOptions(source, archive, unpacked ? { unpack: 'sdk.mjs' } : {});
  for (const [index, name] of ['sdk.mjs', 'package.json'].entries()) {
    f.files[index + 1] = path.join(archive, name);
    virtual.files.set(
      f.files[index + 1],
      path.join(unpacked && name === 'sdk.mjs' ? archive + '.unpacked' : source, name),
    );
  }
  return { ...f, archive, root };
}
describe('Claude automatic required-contract qualification and source witness', () => {
  it('qualifies unchanged ASAR bytes despite a different virtual inode on every stat, but still rejects container edits', async () => {
    const f = await virtualArchive();
    const first = await f.qualify();
    const a = await lstat(f.files[1]),
      b = await lstat(f.files[1]);
    expect(a.ino).not.toBe(b.ino);
    await first.assertCurrent(new AbortController().signal);
    expect((await f.qualify()).identity).toBe(first.identity);
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(1);
    await appendFile(f.archive, 'container changed');
    await expect(first.assertCurrent(new AbortController().signal)).rejects.toThrow(
      'source-changed',
    );
    await expect(f.qualify()).rejects.toThrow('sdk-restart-required');
  });
  it.each(['file', 'directory', 'symlink'] as const)(
    'ignores an unused packed-entry sidecar %s before and after qualification',
    async (kind) => {
      const f = await virtualArchive();
      const sidecar = path.join(f.archive + '.unpacked', 'sdk.mjs');
      await mkdir(path.dirname(sidecar));
      if (kind === 'file') await writeFile(sidecar, 'not the packed source');
      else if (kind === 'directory') await mkdir(sidecar);
      else {
        const target = path.join(f.root, 'unused-target');
        await mkdir(target);
        await symlink(target, sidecar, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const first = await f.qualify();
      await writeFile(
        kind === 'file' ? sidecar : path.join(sidecar, 'unused.txt'),
        'unrelated change',
      );
      await first.assertCurrent(new AbortController().signal);
      expect((await f.qualify()).identity).toBe(first.identity);
      expect(
        vi
          .mocked(lstat)
          .mock.calls.some(([file]) => String(file).startsWith(f.archive + '.unpacked')),
      ).toBe(false);
    },
  );
  it('recognizes a legitimate archive whose entire basename is .asar', async () => {
    const f = await virtualArchive('.asar');
    const first = await f.qualify();
    await first.assertCurrent(new AbortController().signal);
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(1);
  });
  it('retains the virtual reader for an archive inside an ordinary ASAR-named directory', async () => {
    const f = await virtualArchive(path.join('ordinary.asar', 'app.asar'));
    const first = await f.qualify();
    await first.assertCurrent(new AbortController().signal);
    await appendFile(f.archive, 'container changed');
    await expect(first.assertCurrent(new AbortController().signal)).rejects.toThrow(
      'source-changed',
    );
    await expect(f.qualify()).rejects.toThrow('sdk-restart-required');
  });
  it('binds a genuinely unpacked entry to its actual same-size backing file', async () => {
    const f = await virtualArchive('app.asar', true);
    const first = await f.qualify();
    await writeFile(path.join(f.archive + '.unpacked', 'sdk.mjs'), 'owned artifact X');
    await expect(first.assertCurrent(new AbortController().signal)).rejects.toThrow(
      'source-changed',
    );
    await expect(f.qualify()).rejects.toThrow('sdk-restart-required');
  });
  it('caches a proven artifact identity, not a version/hash allowlist, and requalifies a compatible unrelated rebuild', async () => {
    const f = await fixture();
    const first = await f.qualify();
    expect(await f.qualify()).toMatchObject({ identity: first.identity });
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(1);
    await writeFile(f.files[0], 'new compatible build; any version');
    const updated = await f.qualify();
    expect(updated.identity).not.toBe(first.identity);
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(2);
    await expect(first.assertCurrent(new AbortController().signal)).rejects.toThrow(
      'compatibility-source-changed',
    );
    await updated.assertCurrent(new AbortController().signal);
    expect(JSON.stringify(updated)).not.toContain('owned artifact');
  });
  it('refuses same-path replacement even if its bytes are identical; a new lease qualifies that source', async () => {
    const f = await fixture();
    const first = await f.qualify();
    const replacement = f.files[0] + '.new';
    await writeFile(replacement, 'owned artifact 0');
    await rename(replacement, f.files[0]);
    await expect(first.assertCurrent(new AbortController().signal)).rejects.toThrow(
      'source-changed',
    );
    expect((await f.qualify()).identity).not.toBe(first.identity);
  });
  it.each(process.platform === 'win32' ? ['native', 'forward', 'mixed'] : ['native'])(
    'retains ordinary file identity checks inside a directory named app.asar (%s separators)',
    async (spelling) => {
      const f = await fixture();
      const directory = path.join(path.dirname(f.files[0]), 'app.asar');
      await mkdir(directory);
      const entry = path.join(directory, 'sdk.mjs');
      await writeFile(entry, 'owned artifact 1');
      const artifactPath =
        spelling === 'native'
          ? entry
          : spelling === 'forward'
            ? entry.replaceAll('\\', '/')
            : entry.replaceAll('\\', '/').replace('/app.asar/', '\\app.asar/');
      f.files[1] = artifactPath;
      // The exact Electron facade can reject this real directory as an invalid
      // archive. Keep that refusal deterministic while fixture mutations stay physical.
      if (process.versions.electron) virtual.physicalOnly.add(artifactPath);
      const first = await f.qualify();
      await first.assertCurrent(new AbortController().signal);
      expect(first.artifacts).toContain(artifactPath);
      const replacement = entry + '.new';
      await writeFile(replacement, 'owned artifact 1');
      await rename(replacement, entry);
      await expect(first.assertCurrent(new AbortController().signal)).rejects.toThrow(
        'source-changed',
      );
      await expect(f.qualify()).rejects.toThrow('sdk-restart-required');
    },
  );
  it('does not cache failed required contracts or treat optional SDK exports as incompatible', async () => {
    const f = await fixture();
    Object.assign(f.sdk, { futureOptionalCapability: { version: 99 } });
    vi.mocked(probeClaudeCompatibility).mockRejectedValueOnce(
      new Error('claude-cli-compatibility-hooks-not-applied'),
    );
    await expect(f.qualify()).rejects.toThrow('hooks-not-applied');
    await f.qualify();
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(2);
  });
  it.each([
    'query',
    'resolveSettings',
    'createSdkMcpServer',
    'CallToolRequestSchema',
    'ListToolsRequestSchema',
    'closureSdkArtifacts',
  ] as const)('requires SDK %s rather than accepting a newer version string', async (name) => {
    const f = await fixture();
    delete (f.sdk as unknown as Record<string, unknown>)[name];
    await expect(f.qualify()).rejects.toThrow('sdk-contract');
    expect(probeClaudeCompatibility).not.toHaveBeenCalled();
  });
  it('refuses code replacement during qualification and never caches that partial success', async () => {
    const f = await fixture();
    vi.mocked(probeClaudeCompatibility).mockImplementationOnce(async () => {
      await writeFile(f.files[0], 'changed while probing');
    });
    await expect(f.qualify()).rejects.toThrow('source-changed');
    await f.qualify();
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(2);
  });
  it('does not silently use an already loaded SDK after its on-disk artifact changes', async () => {
    const f = await fixture();
    await f.qualify();
    await writeFile(f.files[1], 'new SDK code');
    await expect(f.qualify()).rejects.toThrow('sdk-restart-required');
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(1);
    const freshSdk = { ...f.sdk };
    await qualifyClaudeCompatibility(f.files[0], freshSdk, new AbortController().signal);
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(2);
  });
  it('shares one finite conformance for concurrent requests of the same unchanged code', async () => {
    const f = await fixture();
    let release!: () => void;
    vi.mocked(probeClaudeCompatibility).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const first = f.qualify(),
      second = f.qualify();
    await vi.waitFor(() => expect(probeClaudeCompatibility).toHaveBeenCalledTimes(1));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.identity).toBe(b.identity);
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(1);
  });
  it('preserves cancellation before capture and during a fresh qualification; neither becomes a success', async () => {
    const f = await fixture();
    const controller = new AbortController();
    const reason = new Error('owned-stop');
    controller.abort(reason);
    await expect(f.qualify(controller.signal)).rejects.toBe(reason);
    expect(probeClaudeCompatibility).not.toHaveBeenCalled();
    const during = new AbortController();
    vi.mocked(probeClaudeCompatibility).mockImplementationOnce(async () => {
      during.abort(reason);
    });
    await expect(f.qualify(during.signal)).rejects.toBe(reason);
    await f.qualify();
    expect(probeClaudeCompatibility).toHaveBeenCalledTimes(2);
  });
});
