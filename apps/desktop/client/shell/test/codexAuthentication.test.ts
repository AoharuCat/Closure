import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));

// An entirely virtual filesystem/child. No ACL API, create/delete or credential IO runs.
const fake = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  creationResult: 'closure-owned-root-created',
  aclResult: 'closure-owned-acl-ok',
  linked: new Set<string>(),
  blockedWrites: new Set<string>(),
  watchers: [] as Array<{
    dir: string;
    closed: boolean;
    close: ReturnType<typeof vi.fn>;
    emitEvent: (eventType: string, filename: string | null) => void;
    emitError: (err: Error) => void;
  }>,
  execFile: vi.fn(),
  mkdir: vi.fn(),
  lstat: vi.fn(),
  realpath: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  watch: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFile: fake.execFile }));
vi.mock('node:fs', () => ({ watch: fake.watch }));
vi.mock('node:fs/promises', () => ({
  mkdir: fake.mkdir,
  lstat: fake.lstat,
  realpath: fake.realpath,
  readFile: fake.readFile,
  writeFile: fake.writeFile,
}));
import {
  createCodexAuthenticationRoot,
  CodexAuthenticationLifecycle,
  secureCodexAuthenticationRoot,
  CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/authentication';

const parent = process.platform === 'win32' ? 'C:\\合成 父目录' : '/virtual-parent';
beforeEach(() => {
  vi.clearAllMocks();
  fake.files.clear();
  fake.linked.clear();
  fake.blockedWrites.clear();
  fake.watchers.length = 0;
  fake.creationResult = 'closure-owned-root-created';
  fake.aclResult = 'closure-owned-acl-ok';
  fake.watch.mockImplementation(
    (
      dir: string,
      _opts: unknown,
      listener: (eventType: string, filename: string | null) => void,
    ) => {
      const errorHandlers: Array<(err: Error) => void> = [];
      const entry = {
        dir,
        closed: false,
        close: vi.fn(() => {
          entry.closed = true;
        }),
        emitEvent: (eventType: string, filename: string | null) => {
          listener(eventType, filename);
        },
        emitError: (err: Error) => {
          for (const handler of errorHandlers) handler(err);
        },
      };
      fake.watchers.push(entry);
      return {
        close: entry.close,
        on: (event: string, handler: (err: Error) => void) => {
          if (event === 'error') errorHandlers.push(handler);
        },
      };
    },
  );
  fake.realpath.mockImplementation(async (value) => value);
  fake.lstat.mockImplementation(async (value) => ({
    isDirectory: () => !fake.files.has(value),
    isFile: () => fake.files.has(value),
    isSymbolicLink: () => fake.linked.has(value),
    size: fake.files.get(value)?.length ?? 0,
    uid: process.getuid?.(),
    mode: 0o700,
  }));
  fake.readFile.mockImplementation(async (value) => {
    if (!fake.files.has(value)) throw new Error('virtual missing file');
    return Buffer.from(fake.files.get(value)!);
  });
  fake.writeFile.mockImplementation(async (value, bytes) => {
    if (fake.blockedWrites.has(value)) throw new Error('virtual write failure');
    fake.files.set(value, Buffer.from(bytes));
  });
  fake.execFile.mockImplementation((_executable, args, _options, callback) => {
    const creating = args.at(-1).includes('CreateDirectoryW');
    const output =
      creating && fake.creationResult === 'closure-owned-root-created'
        ? fake.aclResult === 'closure-owned-acl-ok'
          ? fake.creationResult
          : fake.aclResult
        : creating
          ? fake.creationResult
          : fake.aclResult;
    callback(null, output, '');
  });
});
afterEach(() => vi.useRealTimers());

describe.runIf(process.platform === 'win32')(
  'creation-only Windows root (pure virtual protocol)',
  () => {
    it('refuses a collision before reading or writing the existing object', async () => {
      fake.creationResult = 'closure-owned-root-exists';
      await expect(createCodexAuthenticationRoot(parent)).rejects.toMatchObject({
        code: 'codex-authentication-directory-exists',
        retainedEmptyRoot: undefined,
      });
      expect(fake.execFile).toHaveBeenCalledTimes(1);
      expect(fake.writeFile).not.toHaveBeenCalled();
      expect(
        fake.lstat.mock.calls.some(([value]) =>
          value.startsWith(path.join(parent, 'closure-codex-')),
        ),
      ).toBe(false);
    });
    it('passes Unicode and spaces in one native argument and never invokes an existing ACL setter', async () => {
      const root = await createCodexAuthenticationRoot(parent);
      const [executable, args, options] = fake.execFile.mock.calls[0];
      expect(executable).toMatch(/powershell\.exe$/i);
      expect(options.windowsHide).toBe(true);
      expect(
        Object.keys(options.env).filter((key) => key.toLowerCase() === 'psmodulepath'),
      ).toEqual(['PSModulePath']);
      expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
      expect(args[3]).toContain(`Create('${root.replaceAll("'", "''")}',$sid)`);
      expect(args[3]).toContain('Get-Acl -LiteralPath');
      expect(args[3]).toContain('FileSystemRights]::FullControl');
      expect(args[3]).not.toMatch(/icacls|Set-Acl|SetAccessControl|Directory\.CreateDirectory/);
      expect(fake.execFile).toHaveBeenCalledTimes(2);
      expect(fake.execFile.mock.calls[1][1][3]).toContain('.closure-auth-root-owner');
      expect(fake.writeFile.mock.calls.map(([value]) => path.basename(value))).toEqual([
        '.closure-auth-root-owner',
      ]);
    });
    it('retains an uncertain new object on malformed native acknowledgement without credential writes', async () => {
      fake.creationResult = 'unexpected';
      await expect(createCodexAuthenticationRoot(parent)).rejects.toMatchObject({
        code: 'codex-authentication-directory-create-failed',
        retainedEmptyRoot: expect.stringContaining('closure-codex-'),
      });
      expect(fake.execFile).toHaveBeenCalledTimes(1);
      expect(fake.writeFile).not.toHaveBeenCalled();
    });
    it('retains a newly created object when the readonly ACL proof refuses', async () => {
      fake.aclResult = 'closure-owned-acl-outside-refused';
      await expect(createCodexAuthenticationRoot(parent)).rejects.toMatchObject({
        code: 'codex-authentication-acl-unverified',
        retainedEmptyRoot: expect.stringContaining('closure-codex-'),
        guardDiagnostic: {
          stage: 'root-directory',
          reason: 'outside-whitelist',
          authCopied: false,
        },
      });
      expect(fake.writeFile).not.toHaveBeenCalled();
      expect(fake.execFile).toHaveBeenCalledTimes(1);
    });
    it('refuses a linked canonical parent before any child process or write', async () => {
      fake.linked.add(parent);
      await expect(createCodexAuthenticationRoot(parent)).rejects.toMatchObject({
        code: 'codex-authentication-ownership-unverified',
      });
      expect(fake.execFile).not.toHaveBeenCalled();
      expect(fake.writeFile).not.toHaveBeenCalled();
    });
  },
);

describe.runIf(process.platform === 'win32')(
  'allowlisted guard diagnostics (pure virtual child)',
  () => {
    it.each([
      ['closure-owned-acl-owner-refused', 'owner'],
      ['closure-owned-acl-outside-refused', 'outside-whitelist'],
      ['closure-owned-acl-rights-refused', 'current-rights'],
      ['DO_NOT_LEAK_STDOUT', 'invalid-acknowledgement'],
    ])(
      'preserves the actual ACL clause for %s without child output',
      async (acknowledgement, reason) => {
        fake.aclResult = acknowledgement;
        const error = await secureCodexAuthenticationRoot(parent, 'profile-root').catch(
          (value) => value,
        );
        expect(error.guardDiagnostic).toMatchObject({
          stage: 'profile-root',
          reason,
          authCopied: false,
          timedOut: false,
          timeoutMs: CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS,
        });
        expect(error.message).toContain(`guardReason=${reason}`);
        expect(error.message).not.toContain('DO_NOT_LEAK');
        expect(error.message).not.toContain(parent);
      },
    );
    it('distinguishes a configured helper timeout from an ACL refusal', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      fake.execFile.mockImplementation((_executable, _args, options, callback) => {
        vi.setSystemTime(CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS + 1);
        expect(options.timeout).toBe(CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS);
        callback(
          { killed: true, signal: 'SIGTERM', message: 'DO_NOT_LEAK_STDERR_OR_COMMAND' },
          'DO_NOT_LEAK_STDOUT',
        );
      });
      const error = await secureCodexAuthenticationRoot(parent).catch((value) => value);
      expect(error.guardDiagnostic).toEqual({
        stage: 'root-directory',
        reason: 'helper-timeout',
        authCopied: false,
        elapsedMs: CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS + 1,
        timeoutMs: CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS,
        timedOut: true,
      });
      expect(error.message).not.toContain('DO_NOT_LEAK');
    });
    it('allows a valid cold ACL proof after the former5s cap without changing the parent deadline signal', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const controller = new AbortController();
      fake.execFile.mockImplementation((_executable, _args, options, callback) => {
        expect(options.timeout).toBe(CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS);
        expect(options.signal).toBe(controller.signal);
        vi.setSystemTime(6500);
        callback(null, 'closure-owned-acl-ok');
      });
      await expect(
        secureCodexAuthenticationRoot(parent, 'root-directory', controller.signal),
      ).resolves.toBeUndefined();
      expect(fake.execFile).toHaveBeenCalledOnce();
      expect(fake.writeFile).not.toHaveBeenCalled();
    });
    it.each([
      ['AbortError', 'helper-cancelled', false],
      ['TimeoutError', 'helper-deadline', true],
    ] as const)(
      'rejects a late success after the original %s signal with zero marker or credential writes',
      async (name, reason, timedOut) => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const controller = new AbortController();
        fake.execFile.mockImplementation((_executable, _args, options, callback) => {
          expect(options.signal).toBe(controller.signal);
          vi.setSystemTime(900);
          controller.abort(new DOMException('DO_NOT_LEAK_ABORT_REASON', name));
          callback(null, 'closure-owned-acl-ok');
        });
        const error = await secureCodexAuthenticationRoot(
          parent,
          'root-directory',
          controller.signal,
        ).catch((value) => value);
        expect(error.name).toBe(name);
        expect(error.guardDiagnostic).toMatchObject({
          reason,
          timedOut,
          authCopied: false,
          elapsedMs: 900,
          timeoutMs: CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS,
        });
        expect(error.message).not.toContain('DO_NOT_LEAK');
        expect(fake.execFile).toHaveBeenCalledOnce();
        expect(fake.writeFile).not.toHaveBeenCalled();
      },
    );
    it('refuses an already cancelled profile root before any filesystem or helper activity', async () => {
      const controller = new AbortController();
      controller.abort(new DOMException('Owned cancel', 'AbortError'));
      await expect(createCodexAuthenticationRoot(parent, controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
        guardDiagnostic: { stage: 'root-parent', reason: 'helper-cancelled', authCopied: false },
      });
      expect(fake.execFile).not.toHaveBeenCalled();
      expect(fake.lstat).not.toHaveBeenCalled();
      expect(fake.writeFile).not.toHaveBeenCalled();
    });
    it.each([
      ['ENOENT', 'helper-start'],
      [7, 'helper-exit'],
      ['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'helper-output-limit'],
    ])('categorizes %s without exposing raw errors', async (code, reason) => {
      fake.execFile.mockImplementation((_executable, _args, _options, callback) =>
        callback({ code, killed: true, message: 'DO_NOT_LEAK_RAW_ERROR' }, 'DO_NOT_LEAK_OUTPUT'),
      );
      const error = await secureCodexAuthenticationRoot(parent).catch((value) => value);
      expect(error.guardDiagnostic).toMatchObject({ reason, timedOut: false });
      expect(error.message).not.toContain('DO_NOT_LEAK');
    });
    it('preserves the marker stage and exact new object on the final combined ACL refusal', async () => {
      fake.execFile.mockImplementation((_executable, args, _options, callback) =>
        callback(
          null,
          args.at(-1).includes('CreateDirectoryW')
            ? fake.creationResult
            : 'closure-owned-acl-outside-refused',
        ),
      );
      const error = await createCodexAuthenticationRoot(parent).catch((value) => value);
      expect(error.guardDiagnostic).toMatchObject({
        stage: 'root-marker',
        reason: 'outside-whitelist',
        authCopied: false,
      });
      expect(error.retainedEmptyRoot).toContain('closure-codex-');
      expect(error.message).not.toContain(parent);
      expect(fake.execFile).toHaveBeenCalledTimes(2);
      expect(fake.writeFile.mock.calls.map(([value]) => path.basename(value))).toEqual([
        '.closure-auth-root-owner',
      ]);
    });
    it('marks copied credentials only in initialize and retains its denial as first error', async () => {
      const state = lifecycle();
      fake.aclResult = 'closure-owned-acl-owner-refused';
      const error = await state.owner.initialize().catch((value) => value);
      expect(error.guardDiagnostic).toMatchObject({
        stage: 'auth-initialize',
        reason: 'owner',
        authCopied: true,
      });
      expect(state.owner.diagnostic().aclVerified).toBe(false);
      await state.owner.finish();
      expect(error.message).toContain('guardStage=auth-initialize');
    });
    it('adds a retention helper reason without granting an unqualified rotated copy', async () => {
      const state = lifecycle();
      await state.owner.initialize();
      fake.files.set(state.owned, Buffer.from('synthetic-rotated'));
      fake.aclResult = 'closure-owned-acl-rights-refused';
      const error = await state.owner.finish().catch((value) => value);
      expect(error.guardDiagnostic).toMatchObject({
        stage: 'auth-retention',
        reason: 'current-rights',
        authCopied: true,
      });
      expect(error.authenticationDiagnostic).toMatchObject({
        ownedChanged: true,
        aclVerified: false,
        retention: 'unverified',
      });
    });
  },
);

function lifecycle() {
  const root = path.join(parent, 'virtual-owned'),
    home = path.join(root, 'profile'),
    source = path.join(parent, 'auth.json');
  const owned = path.join(home, 'auth.json'),
    bytes = Buffer.from('synthetic-only-original');
  fake.files.set(source, Buffer.from(bytes));
  fake.files.set(owned, Buffer.from(bytes));
  return {
    root,
    home,
    source,
    owned,
    owner: CodexAuthenticationLifecycle.create(root, home, source, source, bytes, bytes),
  };
}
describe('authentication byte/ownership state (pure virtual files)', () => {
  it('keeps an owner available when asynchronous initialization fails', async () => {
    const state = lifecycle();
    fake.blockedWrites.add(path.join(state.root, '.closure-auth-owner'));
    await expect(state.owner.initialize()).rejects.toThrow('virtual write failure');
    await expect(state.owner.finish()).rejects.toMatchObject({
      authenticationDiagnostic: { ownershipVerified: false, retention: 'unverified' },
    });
    expect(
      fake.writeFile.mock.calls.some(([value]) => value.endsWith('.closure-auth-retained.json')),
    ).toBe(false);
  });
  it('compares the exact copied baseline rather than accepting an asynchronous changed reread', async () => {
    const state = lifecycle();
    fake.files.set(state.owned, Buffer.from('synthetic-rotated-before-initialize'));
    await expect(state.owner.initialize()).rejects.toMatchObject({
      authenticationDiagnostic: { ownedChanged: true, sourceChanged: false },
    });
    await expect(state.owner.finish()).rejects.toMatchObject({
      authenticationDiagnostic: { retention: 'retained', ownedChanged: true },
    });
    expect(fake.files.get(state.owned)?.toString()).toBe('synthetic-rotated-before-initialize');
  });
  it('stops for concurrent source change without writing back or retaining the unchanged copy', async () => {
    const state = lifecycle();
    await state.owner.initialize();
    fake.files.set(state.source, Buffer.from('synthetic-concurrent-source'));
    await expect(state.owner.check()).rejects.toMatchObject({
      authenticationDiagnostic: { sourceChanged: true, ownedChanged: false },
    });
    expect(state.owner.signal.aborted).toBe(true);
    await state.owner.finish();
    expect(fake.files.get(state.source)?.toString()).toBe('synthetic-concurrent-source');
    expect(
      fake.writeFile.mock.calls.some(
        ([value]) => value === state.source || value.endsWith('.closure-auth-retained.json'),
      ),
    ).toBe(false);
  });
  it('never labels a changed copy safely retained after the nonce marker is replaced', async () => {
    const state = lifecycle();
    await state.owner.initialize();
    fake.files.set(state.owned, Buffer.from('synthetic-rotated'));
    fake.files.set(path.join(state.root, '.closure-auth-owner'), Buffer.from('foreign marker'));
    await expect(state.owner.check()).rejects.toMatchObject({
      authenticationDiagnostic: { ownershipVerified: false, retention: 'unverified' },
    });
    await expect(state.owner.finish()).rejects.toMatchObject({
      authenticationDiagnostic: { retention: 'unverified' },
    });
    expect(
      fake.writeFile.mock.calls.some(([value]) => value.endsWith('.closure-auth-retained.json')),
    ).toBe(false);
  });
  it.runIf(process.platform === 'win32')(
    'preserves a changed copy when its fresh ACL proof becomes unqualified',
    async () => {
      const state = lifecycle();
      await state.owner.initialize();
      fake.files.set(state.owned, Buffer.from('synthetic-rotated'));
      await expect(state.owner.check()).rejects.toMatchObject({
        code: 'codex-authentication-state-changed',
      });
      fake.aclResult = 'unqualified';
      await expect(state.owner.finish()).rejects.toMatchObject({
        authenticationDiagnostic: {
          ownedChanged: true,
          aclVerified: false,
          retention: 'unverified',
        },
      });
      expect(fake.files.get(state.owned)?.toString()).toBe('synthetic-rotated');
      expect(
        fake.writeFile.mock.calls.some(([value]) => value.endsWith('.closure-auth-retained.json')),
      ).toBe(false);
    },
  );
  it.runIf(process.platform !== 'win32')(
    'preserves a changed copy when its fresh POSIX mode becomes unqualified',
    async () => {
      const state = lifecycle();
      await state.owner.initialize();
      fake.files.set(state.owned, Buffer.from('synthetic-rotated'));
      await expect(state.owner.check()).rejects.toMatchObject({
        code: 'codex-authentication-state-changed',
      });
      fake.lstat.mockImplementationOnce(async () => ({
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
        size: fake.files.get(state.owned)?.length ?? 0,
        uid: process.getuid?.(),
        mode: 0o600,
      }));
      fake.lstat.mockImplementation(async (value) => ({
        isDirectory: () => !fake.files.has(value),
        isFile: () => fake.files.has(value),
        isSymbolicLink: () => fake.linked.has(value),
        size: fake.files.get(value)?.length ?? 0,
        uid: process.getuid?.(),
        mode: value === state.owned ? 0o644 : 0o700,
      }));
      await expect(state.owner.finish()).rejects.toMatchObject({
        authenticationDiagnostic: {
          ownedChanged: true,
          aclVerified: false,
          retention: 'unverified',
        },
      });
      expect(fake.files.get(state.owned)?.toString()).toBe('synthetic-rotated');
      expect(
        fake.writeFile.mock.calls.some(([value]) => value.endsWith('.closure-auth-retained.json')),
      ).toBe(false);
    },
  );
  it('refuses a pre-existing retention receipt without overwriting it or leaking the IO error', async () => {
    const state = lifecycle();
    await state.owner.initialize();
    fake.files.set(state.owned, Buffer.from('synthetic-rotated'));
    const receipt = path.join(state.root, '.closure-auth-retained.json');
    fake.files.set(receipt, Buffer.from('foreign receipt'));
    fake.blockedWrites.add(receipt);
    await expect(state.owner.finish()).rejects.toMatchObject({
      code: 'codex-authentication-state-changed',
      authenticationDiagnostic: { ownedChanged: true, retention: 'unverified' },
    });
    expect(fake.files.get(receipt)?.toString()).toBe('foreign receipt');
    expect(fake.writeFile.mock.calls.find(([value]) => value === receipt)?.[2]).toMatchObject({
      flag: 'wx',
    });
  });
  // 2026-10-20 依赖现代化（check 补位）：冻结 canonical 漂移面回归。生产语义是
  // samePath(realpath(source), frozen sourceRealPath)——右側冻结。若两侧都取 live
  // realpath，本形状（祖先重定向到逐字节同源 decoy）会双双解析到 decoy 而漏报；
  // 哈希/尺寸面在该形状下恒等，canonical 漂移是唯一可检信号。
  it('detects a byte-identical canonical retarget of the recorded source tree', async () => {
    const root = path.join(parent, 'virtual-owned'),
      home = path.join(root, 'profile');
    const realParent = path.join(parent, 'real'),
      decoyParent = path.join(parent, 'decoy');
    const source = path.join(realParent, 'auth.json'),
      owned = path.join(home, 'auth.json');
    const bytes = Buffer.from('synthetic-only-original');
    fake.files.set(source, Buffer.from(bytes));
    fake.files.set(owned, Buffer.from(bytes));
    fake.files.set(path.join(decoyParent, 'auth.json'), Buffer.from(bytes));
    const owner = CodexAuthenticationLifecycle.create(root, home, source, source, bytes, bytes);
    await owner.initialize(); // identity realpath at freeze time: canonical == spelling
    fake.realpath.mockImplementation(async (value) =>
      typeof value === 'string' && value.startsWith(realParent)
        ? decoyParent + value.slice(realParent.length)
        : value,
    );
    await expect(owner.check()).rejects.toMatchObject({
      authenticationDiagnostic: { sourceChanged: true, ownedChanged: false },
    });
  });
  // 8.3 面（Node 24 realpath 展开短名）：source 以短拼写给出、冻结侧记录长 canonical、
  // live realpath 把短拼写展开到 canonical——check 必须通过（拼写无关，canonical 等价）。
  it('accepts a short-spelled source whose realpath expands to the frozen canonical form', async () => {
    const root = path.join(parent, 'virtual-owned'),
      home = path.join(root, 'profile');
    const shortParent = path.join(parent, 'SHORT~1'),
      canonicalParent = path.join(parent, 'long-application-directory');
    const source = path.join(shortParent, 'auth.json'),
      owned = path.join(home, 'auth.json');
    const canonicalSource = path.join(canonicalParent, 'auth.json');
    const bytes = Buffer.from('synthetic-only-original');
    fake.files.set(canonicalSource, Buffer.from(bytes));
    fake.files.set(owned, Buffer.from(bytes));
    fake.files.set(source, Buffer.from(bytes));
    const owner = CodexAuthenticationLifecycle.create(
      root,
      home,
      source,
      canonicalSource,
      bytes,
      bytes,
    );
    fake.realpath.mockImplementation(async (value) =>
      typeof value === 'string' && value.startsWith(shortParent)
        ? canonicalParent + value.slice(shortParent.length)
        : value,
    );
    await owner.initialize();
    await owner.check();
    expect(owner.diagnostic().sourceChanged).toBe(false);
    owner.stop();
  });
});

describe('parent-directory fs.watch lifecycle, error trigger, and managed pending-write deadline', () => {
  it('watches unique parent directories, ignores sibling noise, and aborts on target or null atomic-rename events', async () => {
    vi.useFakeTimers();
    const state = lifecycle();
    await state.owner.initialize();
    expect(fake.watchers.map((w) => w.dir)).toEqual([
      path.dirname(state.source),
      path.dirname(state.owned),
    ]);
    expect(fake.watchers.every((w) => !w.closed)).toBe(true);

    // Mutate source but emit an unrelated sibling filename -> ignored
    fake.files.set(state.source, Buffer.from('synthetic-renamed-source'));
    fake.watchers[0]!.emitEvent('rename', 'unrelated.tmp');
    await vi.advanceTimersByTimeAsync(150);
    expect(state.owner.signal.aborted).toBe(false);

    // Null filename (atomic rename / OS overflow) triggers debounced check and aborts
    fake.watchers[0]!.emitEvent('rename', null);
    await vi.advanceTimersByTimeAsync(150);
    expect(state.owner.signal.aborted).toBe(true);
    expect(state.owner.diagnostic().sourceChanged).toBe(true);
    expect(fake.watchers.every((w) => w.closed)).toBe(true);
  });

  it('triggers check on watcher error events instead of swallowing them', async () => {
    vi.useFakeTimers();
    const state = lifecycle();
    await state.owner.initialize();
    fake.files.set(state.owned, Buffer.from('synthetic-corrupted-owned'));
    fake.watchers[1]!.emitError(new Error('EPERM'));
    await vi.advanceTimersByTimeAsync(150);
    expect(state.owner.signal.aborted).toBe(true);
    expect(state.owner.diagnostic().ownedChanged).toBe(true);
    expect(fake.watchers.every((w) => w.closed)).toBe(true);
  });

  it('closes all watchers with zero leaks on stop()/finish() and ignores post-stop watcher events', async () => {
    vi.useFakeTimers();
    const state = lifecycle();
    await state.owner.initialize();
    const [sourceWatcher, ownedWatcher] = fake.watchers;
    state.owner.stop();
    expect(sourceWatcher!.close).toHaveBeenCalledTimes(1);
    expect(ownedWatcher!.close).toHaveBeenCalledTimes(1);

    // Mutate after stop() and emit queued OS event -> must not run check or abort
    fake.files.set(state.source, Buffer.from('mutated-after-stop'));
    const readCountBefore = fake.readFile.mock.calls.length;
    sourceWatcher!.emitEvent('change', 'auth.json');
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.readFile.mock.calls.length).toBe(readCountBefore);
    expect(state.owner.signal.aborted).toBe(false);
  });

  it('aborts mid-run at the managed pending-write deadline even if no further fs.watch event arrives', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const root = path.join(parent, 'virtual-owned'),
      home = path.join(root, 'profile'),
      source = path.join(parent, 'auth.json');
    const owned = path.join(home, 'auth.json'),
      bytes = Buffer.from('synthetic-only-original');
    fake.files.set(source, Buffer.from(bytes));
    fake.files.set(owned, Buffer.from(bytes));

    const deadline = 1_010_000;
    let pending = false;
    let notifyPending: ((d: number) => void) | undefined;
    const managedStub = {
      observationSignal: () => new AbortController().signal,
      assertCurrent: vi.fn(async () => undefined),
      hasPendingWrite: () => pending,
      pendingWriteDeadline: () => (pending ? deadline : undefined),
      onPendingWrite: (cb: (d: number) => void) => {
        notifyPending = cb;
        return () => {
          notifyPending = undefined;
        };
      },
      observe: vi.fn(async () =>
        Date.now() >= deadline ? ('refused' as const) : ('pending' as const),
      ),
      stopQuery: vi.fn(async () => undefined),
    };
    const owner = CodexAuthenticationLifecycle.create(
      root,
      home,
      source,
      source,
      bytes,
      bytes,
      managedStub as unknown as import('@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuth').CodexManagedAuthLease,
    );
    await owner.initialize();

    // Broker records a pending write mid-run; CLI never writes ownedFile (no fs.watch events fire).
    pending = true;
    notifyPending?.(deadline);
    await vi.advanceTimersByTimeAsync(9_500);
    expect(owner.signal.aborted).toBe(false);

    // Passing the deadline fires the one-shot timer and aborts with codex-managed-auth-write-unconfirmed
    await vi.advanceTimersByTimeAsync(600);
    expect(owner.signal.aborted).toBe(true);
    expect((owner.signal.reason as { code?: string })?.code).toBe(
      'codex-managed-auth-write-unconfirmed',
    );
    expect(fake.watchers.every((w) => w.closed)).toBe(true);
    expect(notifyPending).toBeUndefined();
  });
});
