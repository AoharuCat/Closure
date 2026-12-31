import { EventEmitter } from 'node:events';
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
  chmod,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDarwinStaticToolchainPaths as buildDarwinCommonToolchainPaths,
  getCachedDarwinHydratedPath,
  hydrateDarwinProcessPath,
  parsePathHelperOutput,
  resetDarwinShellPathCacheForTest as resetMacosShellPathCacheForTest,
} from '@closure/shell-core/platform/adapter/darwin/shellPath';
import {
  parseScutilProxyOutput,
  resetDarwinShellAndProxyCacheForTest as resetSystemProxyCacheForTest,
  resolveDarwinSystemProxy as resolveMacosSystemProxy,
} from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import {
  buildCliProxyEnvOverlay as buildCliProxyEnv,
  matchesNoProxyHost,
  parseElectronResolveProxyResult,
} from '@closure/shell-core/platform/adapter/sharedProxy';
import {
  hasActiveSystemProxyForUrl,
  probeClaudeCodeKeychainCredentials,
  probeCodexKeychainCredentials,
} from './platform/adapterTestShims';
const getHydratedPosixPath = (env?: NodeJS.ProcessEnv, _opts?: unknown) =>
  getCachedDarwinHydratedPath(env, env?.HOME);
import {
  discoverExternalMcpConfigs,
  redactExternalMcpEnvKeys,
  sanitizeExternalMcpUrl,
} from '@closure/pi-runtime-host/mcp/externalConfigDiscovery';
import {
  isLocalLoopbackProviderUrl,
  probeLocalRuntimes,
} from '@closure/pi-runtime-host/model/localRuntimeProbe';
import { _setProcTreeDepsForTest, snapshotProcesses } from '@closure/pi-runtime-host/mcp/procTree';
import { createScopedMcpFetch } from '@closure/pi-runtime-host/mcp/scopedFetch';
import { systemFetch } from '@closure/shell-core/net/systemFetch';
import {
  claudeEnvironment,
  createClaudeProfile,
  resolveClaudeExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { resolveCodexCommand } from '@closure/pi-runtime-host/runtime/cliBridge/codex/process';
import {
  createCodexProfile,
  resolveCodexAuthenticationReference,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/profile';
import {
  defaultAgyExecutableCandidates,
  knownLocations,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityCatalog';
import {
  resolveAntigravityOutboundProxy,
  resolveAntigravityProxyEnvironment,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityProxy';
import { startAgyPosixSandboxProcess } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityPosixSandbox';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import { probeAntigravityAcpCli } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpBinaryContract';
import { bridgePipeName } from '../main/ipc/agyBridge';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import {
  generateEmbeddings,
  getInsecureDispatcher,
  listModels,
  rerank,
  resolveProxyDispatcherForUrl,
  setProtocolFetch,
} from '@closure/model-protocols';
import type { ResolvedModel } from '@closure/shared-contracts';
const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function withMockedPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc);
  }
}
async function withMockedPlatformAsync<T>(
  platform: NodeJS.Platform,
  fn: () => Promise<T>,
): Promise<T> {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc);
  }
}

/**
 * Builds a minimal valid 64-bit Mach-O arm64 synthetic binary containing:
 * - __TEXT,__text executable section
 * - __TEXT,__const immutable section with the 7 required ACP literals + unique Google OAuth clientId/secret
 * - __DATA_CONST,__gopclntab immutable section with Go 1.20+ pclntab defining RegisterFlags, acp.runWith, getOauthParams, morestack, morestack_noctxt
 */
function buildSyntheticMachoArm64AcpBinary(opts: {
  clientId: string;
  clientSecret: string;
  packedWithoutNul?: boolean;
}): Buffer {
  const textAddr = 0x100001000;
  const textRaw = 0x1000;
  const textSize = 0x1000;

  const constAddr = 0x100002000;
  const constRaw = 0x2000;
  const oauthSegment = opts.packedWithoutNul
    ? `GoRodataPrefix${opts.clientId}${opts.clientSecret}TrailingGoLiteral123`
    : `${opts.clientId}\0${opts.clientSecret}`;
  const constPayload = Buffer.from(
    [
      'Antigravity ACP Server',
      'gemini-dir',
      'app-data-dir',
      'include-default-customizations',
      'disable-telemetry',
      'log-file',
      'disableBuiltInTools',
      oauthSegment,
    ].join('\0') + '\0',
    'utf8',
  );
  const constSize = Math.max(0x1000, Math.ceil(constPayload.length / 0x1000) * 0x1000);

  const symbols = [
    'google3/third_party/jetski/cli/acp/acp.RegisterFlags',
    'google3/third_party/jetski/cli/acp/acp.runWith',
    'google3/third_party/jetski/cli/backend/auth/auth.getOauthParams',
    'runtime.morestack',
    'runtime.morestack_noctxt',
  ];
  const pclntabAddr = constAddr + constSize;
  const pclntabRaw = constRaw + constSize;
  const pclntabBuf = Buffer.alloc(0x1000);
  // Go 1.20+ pclntab magic + arm64 trailer (0x00, 0x00, 0x04, 0x08)
  pclntabBuf.writeUInt32LE(0xfffffff1, 0);
  pclntabBuf[4] = 0x00;
  pclntabBuf[5] = 0x00;
  pclntabBuf[6] = 0x04;
  pclntabBuf[7] = 0x08;
  pclntabBuf.writeBigUInt64LE(BigInt(symbols.length), 8);
  pclntabBuf.writeBigUInt64LE(BigInt(textAddr), 24);
  const namesOffset = 0x80;
  const tableOffset = 0x400;
  pclntabBuf.writeBigUInt64LE(BigInt(namesOffset), 32);
  pclntabBuf.writeBigUInt64LE(BigInt(tableOffset), 64);

  let nameCursor = namesOffset;
  const nameOffsets: number[] = [];
  for (const sym of symbols) {
    nameOffsets.push(nameCursor - namesOffset);
    const b = Buffer.from(`${sym}\0`, 'utf8');
    b.copy(pclntabBuf, nameCursor);
    nameCursor += b.length;
  }

  const funcDetailsStart = tableOffset + symbols.length * 8 + 16;
  for (let i = 0; i < symbols.length; i++) {
    const entryAt = tableOffset + i * 8;
    const funcOff = i * 0x40;
    const detailOff = funcDetailsStart + i * 16 - tableOffset;
    pclntabBuf.writeUInt32LE(funcOff, entryAt);
    pclntabBuf.writeUInt32LE(detailOff, entryAt + 4);
    pclntabBuf.writeUInt32LE(funcOff, funcDetailsStart + i * 16);
    pclntabBuf.writeUInt32LE(nameOffsets[i]!, funcDetailsStart + i * 16 + 4);
  }
  // End sentinel entry
  pclntabBuf.writeUInt32LE(symbols.length * 0x40, tableOffset + symbols.length * 8);

  const totalSize = pclntabRaw + pclntabBuf.length;
  const buf = Buffer.alloc(totalSize);

  // Mach-O 64 header
  buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  buf.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  buf.writeUInt32LE(0, 8);
  buf.writeUInt32LE(2, 12); // MH_EXECUTE
  buf.writeUInt32LE(2, 16); // ncmds = 2 (__TEXT, __DATA_CONST)

  // Command 1: LC_SEGMENT_64 __TEXT with 2 sections (__text, __const)
  const cmd1Size = 72 + 2 * 80;
  // Command 2: LC_SEGMENT_64 __DATA_CONST with 1 section (__gopclntab)
  const cmd2Size = 72 + 1 * 80;
  buf.writeUInt32LE(cmd1Size + cmd2Size, 20); // sizeofcmds

  const writeSection = (
    offset: number,
    sectName: string,
    segName: string,
    addr: number,
    size: number,
    raw: number,
    flags: number,
  ) => {
    buf.write(sectName, offset, 16, 'latin1');
    buf.write(segName, offset + 16, 16, 'latin1');
    buf.writeBigUInt64LE(BigInt(addr), offset + 32);
    buf.writeBigUInt64LE(BigInt(size), offset + 40);
    buf.writeUInt32LE(raw, offset + 48);
    buf.writeUInt32LE(flags, offset + 64);
  };

  let cur = 32;
  buf.writeUInt32LE(0x19, cur); // LC_SEGMENT_64
  buf.writeUInt32LE(cmd1Size, cur + 4);
  buf.write('__TEXT', cur + 8, 16, 'latin1');
  buf.writeUInt32LE(0x5, cur + 60); // initprot: R | X
  buf.writeUInt32LE(2, cur + 64); // nsects
  buf.writeUInt32LE(0, cur + 68);
  writeSection(cur + 72, '__text', '__TEXT', textAddr, textSize, textRaw, 0x80000400);
  writeSection(cur + 72 + 80, '__const', '__TEXT', constAddr, constSize, constRaw, 0x0);

  cur += cmd1Size;
  buf.writeUInt32LE(0x19, cur);
  buf.writeUInt32LE(cmd2Size, cur + 4);
  buf.write('__DATA_CONST', cur + 8, 16, 'latin1');
  buf.writeUInt32LE(0x1, cur + 60); // initprot: R only
  buf.writeUInt32LE(1, cur + 64); // nsects
  buf.writeUInt32LE(0x10, cur + 68); // SG_READ_ONLY
  writeSection(
    cur + 72,
    '__gopclntab',
    '__DATA_CONST',
    pclntabAddr,
    pclntabBuf.length,
    pclntabRaw,
    0x0,
  );

  constPayload.copy(buf, constRaw);
  pclntabBuf.copy(buf, pclntabRaw);
  return buf;
}

describe('Wave A1 macOS CLI / MCP / Proxy / Local Runtime adaptation (mocked darwin)', () => {
  afterEach(async () => {
    resetMacosShellPathCacheForTest();
    resetSystemProxyCacheForTest();
    setProtocolFetch(undefined);
    _setProcTreeDepsForTest(null);
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  describe('1. macOS GUI PATH hydration (macosShellPath)', () => {
    it('probes login shell PATH, strips banner noise, and resolves static toolchains', async () => {
      const execCalls: Array<{ file: string; args: readonly string[] }> = [];
      const env: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        SHELL: '/bin/zsh',
        HOME: '/Users/alice',
      };

      const res = await hydrateDarwinProcessPath(
        { timeoutMs: 2_000 },
        {
          homeDir: '/Users/alice',
          env,
          isFileFn: async (p) => p === '/bin/zsh',
          readFileFn: async () => '/bin/zsh\n/bin/bash\n',
          execFileFn: async (file, args) => {
            execCalls.push({ file, args });
            return {
              stdout:
                'Last login: noisy motd\n__CLOSURE_PATH_START__/opt/homebrew/bin:/Users/alice/custom/bin:/usr/bin__CLOSURE_PATH_END__\n',
              stderr: '',
            };
          },
        },
      );

      expect(execCalls[0]?.file).toBe('/bin/zsh');
      expect(execCalls[0]?.args[0]).toBe('-lc');
      const parts = res.path.split(':');
      expect(parts[0]).toBe('/opt/homebrew/bin');
      expect(parts).toContain('/Users/alice/custom/bin');
      expect(parts).toContain('/Users/alice/.local/bin');
      expect(parts).toContain('/Users/alice/.volta/bin');
      expect(parts).toContain('/Users/alice/.cargo/bin');
      expect(parts).toContain('/Users/alice/.pyenv/shims');
      expect(parts).toContain('/Users/alice/.local/share/mise/shims');
      expect(parts).toContain('/Users/alice/.fnm/aliases/default/bin');
      expect(parts.indexOf('/opt/homebrew/bin')).toBeLessThan(parts.indexOf('/usr/bin'));
      // Deduplicated
      expect(new Set(parts).size).toBe(parts.length);
      expect(env.PATH).toBe(res.path);
    });

    it('falls back to /usr/libexec/path_helper when login shell fails and rejects injected SHELL paths', async () => {
      const filesCalled: string[] = [];
      const res = await hydrateDarwinProcessPath(
        { timeoutMs: 2_000 },
        {
          homeDir: '/Users/bob',
          env: {
            PATH: '/usr/bin:/bin',
            SHELL: '/bin/zsh; touch /tmp/pwned',
            HOME: '/Users/bob',
          },
          isFileFn: async () => false,
          readFileFn: async () => '/bin/zsh\n',
          execFileFn: async (file) => {
            filesCalled.push(file);
            if (file === '/bin/zsh') throw new Error('ETIMEDOUT');
            return {
              stdout: 'PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"; export PATH;\n',
              stderr: '',
            };
          },
        },
      );

      expect(filesCalled).toEqual(['/bin/zsh', '/usr/libexec/path_helper']);
      expect(res.path.split(':')).toContain('/usr/local/bin');
      expect(res.path.split(':')).toContain('/opt/homebrew/bin');
      expect(parsePathHelperOutput('PATH="/opt/local/bin:/usr/bin"; export PATH;')).toBe(
        '/opt/local/bin:/usr/bin',
      );
      expect(buildDarwinCommonToolchainPaths('/Users/bob')).toContain('/opt/homebrew/sbin');
    });
  });

  describe('2. macOS BSD ps -axww -o multi-column procTree parsing', () => {
    it('invokes BSD/GNU-compatible separate -o flags with -ww so long >80-col command lines keep markers intact', async () => {
      const invoked: Array<{ file: string; args: readonly string[] }> = [];
      const longMarker = `--closure-mcp-owner=${'a'.repeat(96)}`;
      _setProcTreeDepsForTest({
        platform: 'darwin',
        execFileAsync: async (file, args) => {
          invoked.push({ file, args });
          return {
            stdout: [
              ` 4123   900 Sun Nov 28 08:00:00 2026 /opt/homebrew/bin/node /Users/alice/very/long/path/to/mcp-server/dist/index.mjs ${longMarker}`,
            ].join('\n'),
            stderr: '',
          };
        },
      });

      const list = await snapshotProcesses();
      expect(invoked).toEqual([
        {
          file: 'ps',
          args: ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'args='],
        },
      ]);
      expect(list).toHaveLength(1);
      expect(list[0]?.pid).toBe(4123);
      expect(list[0]?.parentPid).toBe(900);
      expect(list[0]?.commandLine).toContain(longMarker);
    });

    it('falls back to separate -o comm= when args= fails on darwin', async () => {
      const calls: Array<readonly string[]> = [];
      _setProcTreeDepsForTest({
        platform: 'darwin',
        execFileAsync: async (_file, args) => {
          calls.push(args);
          if (calls.length === 1) throw new Error('args rejected');
          return { stdout: ' 42 1 Sun Nov 28 08:00:00 2026 /usr/bin/node\n', stderr: '' };
        },
      });
      const list = await snapshotProcesses();
      expect(calls).toEqual([
        ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'args='],
        ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='],
      ]);
      expect(list[0]?.pid).toBe(42);
    });
  });

  describe('3. macOS Keychain reader, Claude Code & Codex symlink/Keychain/TMPDIR/proxy', () => {
    it('reads Claude Code and Codex credentials via /usr/bin/security without shell and never leaks secrets in errors', async () => {
      const secretToken = 'sk-ant-oat01-super-secret-token-value';
      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const kc = await probeClaudeCodeKeychainCredentials({
        platform: 'darwin',
        execFileAsync: async (file, args) => {
          calls.push({ file, args });
          return {
            stdout:
              JSON.stringify({
                claudeAiOauth: { accessToken: secretToken, expiresAt: Date.now() + 60_000 },
              }) + '\n',
            stderr: '',
          };
        },
      });

      expect(calls).toEqual([
        {
          file: '/usr/bin/security',
          args: ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        },
      ]);
      expect(kc.found).toBe(true);
      expect(kc.expired).toBe(false);

      // Failure classification never leaks raw stderr or secret
      const denied = await probeClaudeCodeKeychainCredentials({
        platform: 'darwin',
        execFileAsync: async () => {
          throw Object.assign(new Error(`failed with ${secretToken}`), {
            code: 36,
            stderr: `User interaction is not allowed (${secretToken})`,
          });
        },
      });
      expect(denied).toEqual({ tool: 'claude-code', found: false, reason: 'locked' });
      expect(JSON.stringify(denied)).not.toContain(secretToken);

      const codexKc = await probeCodexKeychainCredentials({
        platform: 'darwin',
        execFileAsync: async (_file, args) => {
          if (args.includes('Codex Auth')) {
            return {
              stdout: JSON.stringify({
                auth_mode: 'apikey',
                OPENAI_API_KEY: 'sk-codex-keychain-fixture',
              }),
              stderr: '',
            };
          }
          throw Object.assign(new Error('not found'), { code: 44 });
        },
      });
      expect(codexKc.found).toBe(true);
      expect(codexKc.hasApiKey).toBe(true);
    });

    it('creates Claude profile from macOS Keychain credentials, sets TMPDIR, and forwards OS proxy without accepting ambient untrusted HTTP_PROXY', async () => {
      const home = await makeTempDir('closure-claude-kc-');
      const profile = await createClaudeProfile(undefined, {
        home,
        env: { HTTP_PROXY: 'http://untrusted-ambient:9999' },
        probeKeychain: async () => ({
          tool: 'claude-code' as const,
          found: true,
          expired: false,
          rawJson: JSON.stringify({
            claudeAiOauth: { accessToken: 'kc-oauth-token', expiresAt: Date.now() + 300_000 },
          }),
        }),
        resolveProxy: async () => ({
          url: 'http://127.0.0.1:7890',
          protocol: 'http:',
          host: '127.0.0.1',
          port: 7890,
          noProxy: ['localhost', '127.0.0.1'],
          source: 'scutil',
        }),
      });
      try {
        expect(profile.configuration).toEqual({
          configurationSource: 'cli-login',
          authenticationMethod: 'cli-session',
        });
        expect(profile.env.TMPDIR).toBe(path.join(profile.cwd, 'tmp'));
        expect(profile.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
        expect(profile.env.HTTP_PROXY).toBe('http://127.0.0.1:7890');
        expect(profile.env.NO_PROXY).toBe(
          process.platform === 'linux' ? '127.0.0.1,localhost,::1' : 'localhost,127.0.0.1',
        );
      } finally {
        await profile.close();
      }

      // Ambient untrusted HTTP_PROXY is still filtered in claudeEnvironment
      const isolatedEnv = claudeEnvironment(home, { HTTP_PROXY: 'forbidden' });
      expect('HTTP_PROXY' in isolatedEnv).toBe(false);
      expect(isolatedEnv.TMPDIR).toBe(path.join(home, 'tmp'));
    });

    it('resolves symlinked Claude & Codex executables to canonical realpath targets and probes Codex Keychain', async () => {
      const root = await makeTempDir('closure-cli-symlink-');
      const realDir = path.join(root, 'cellar');
      const binDir = path.join(root, 'bin');
      await mkdir(realDir, { recursive: true });
      await mkdir(binDir, { recursive: true });
      const realClaude = path.join(realDir, process.platform === 'win32' ? 'claude.exe' : 'claude');
      const realCodex = path.join(realDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
      await writeFile(realClaude, '#!/bin/sh\necho claude\n');
      await writeFile(realCodex, '#!/bin/sh\necho codex\n');
      if (process.platform !== 'win32') {
        await chmod(realClaude, 0o755);
        await chmod(realCodex, 0o755);
      }

      const linkClaude = path.join(
        binDir,
        process.platform === 'win32' ? 'claude-link.exe' : 'claude',
      );
      const linkCodex = path.join(
        binDir,
        process.platform === 'win32' ? 'codex-link.exe' : 'codex',
      );
      let symlinksSupported = true;
      try {
        await symlink(realClaude, linkClaude, 'file');
        await symlink(realCodex, linkCodex, 'file');
      } catch {
        symlinksSupported = false;
      }

      if (symlinksSupported) {
        const resolvedClaude = await resolveClaudeExecutable(linkClaude);
        expect(resolvedClaude).toBe(await realpath(realClaude));
        const resolvedCodex = resolveCodexCommand(linkCodex);
        expect(resolvedCodex.executable).toBe(await realpath(realCodex));
        expect(resolvedCodex.command).toBe(await realpath(realCodex));
      } else {
        // Fallback when Windows lacks SeCreateSymbolicLinkPrivilege: still resolves canonical realpath
        expect(await resolveClaudeExecutable(realClaude)).toBe(await realpath(realClaude));
        expect(resolveCodexCommand(realCodex).command).toBe(await realpath(realCodex));
      }

      // Codex Keychain probe: OAuth tokens require dedicated login; API key succeeds
      const emptyHome = await makeTempDir('closure-codex-empty-');
      await expect(
        resolveCodexAuthenticationReference(undefined, undefined, {
          homeDir: emptyHome,
          env: {},
          probeKeychain: async () => ({
            tool: 'codex' as const,
            found: true,
            hasTokens: true,
            hasApiKey: false,
            rawJson: JSON.stringify({
              auth_mode: 'chatgpt',
              tokens: { access_token: 'tok', refresh_token: 'ref', id_token: 'id' },
            }),
          }),
        }),
      ).rejects.toThrow('codex-dedicated-login-required');

      const ref = await resolveCodexAuthenticationReference(undefined, undefined, {
        homeDir: emptyHome,
        env: {},
        probeKeychain: async () => ({
          tool: 'codex' as const,
          found: true,
          hasApiKey: true,
          hasTokens: false,
          rawJson: JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-local-fixture' }),
        }),
      });
      expect(ref).toBe('keychain:codex-auth');

      const codexCmd = resolveCodexCommand(realCodex);
      const codexProfile = await createCodexProfile(codexCmd, undefined, undefined, {
        homeDir: emptyHome,
        env: {},
        defaultAuthentication: false,
        resolveProxy: async () => ({
          url: 'socks5://127.0.0.1:1080',
          protocol: 'socks5:',
          host: '127.0.0.1',
          port: 1080,
          noProxy: ['localhost'],
          source: 'scutil',
        }),
      });
      try {
        expect(codexProfile.env.ALL_PROXY).toBe('socks5://127.0.0.1:1080');
        expect(codexProfile.env.TMPDIR).toBe(path.join(codexProfile.root, 'temp'));
      } finally {
        await codexProfile.cleanup();
      }
    });
  });

  describe('4. System proxy resolver (Electron session + scutil + socks5 + scopedFetch + model-protocols)', () => {
    it('parses Electron resolveProxy strings, macOS scutil --proxy output, NO_PROXY exceptions, and builds non-overwriting CLI proxy env', async () => {
      expect(parseElectronResolveProxyResult('PROXY 127.0.0.1:7890; DIRECT')).toEqual({
        url: 'http://127.0.0.1:7890',
        protocol: 'http:',
        host: '127.0.0.1',
        port: 7890,
      });
      expect(parseElectronResolveProxyResult('SOCKS5 127.0.0.1:1080')).toEqual({
        url: 'socks5://127.0.0.1:1080',
        protocol: 'socks5:',
        host: '127.0.0.1',
        port: 1080,
      });
      expect(parseElectronResolveProxyResult('DIRECT')).toBeUndefined();

      const scutilStdout = `<dictionary> { ExceptionsList : <array> { 0 : *.local\n1 : 169.254/16\n2 : internal.corp.example }\nHTTPEnable : 0\nHTTPSEnable : 0\nSOCKSEnable : 1\nSOCKSProxy : 127.0.0.1\nSOCKSPort : 7891 }`;
      const parsedScutil = parseScutilProxyOutput(scutilStdout);
      expect(parsedScutil.socksProxy).toBe('socks5://127.0.0.1:7891');
      expect(parsedScutil.exceptionsList).toEqual([
        '*.local',
        '169.254/16',
        'internal.corp.example',
      ]);
      expect(matchesNoProxyHost('printer.local', parsedScutil.exceptionsList)).toBe(true);
      expect(matchesNoProxyHost('api.openai.com', parsedScutil.exceptionsList)).toBe(false);

      const resolved = await resolveMacosSystemProxy(
        'https://api.openai.com/v1/models',
        {
          env: {},
          bypassCache: true,
          resolveSessionProxy: async () => undefined,
        },
        {
          execFileFn: async () => ({ stdout: scutilStdout, stderr: '' }),
        },
      );
      expect(resolved).toMatchObject({
        url: 'socks5://127.0.0.1:7891',
        protocol: 'socks5:',
        host: '127.0.0.1',
        port: 7891,
        source: 'scutil',
      });

      const bypassed = await hasActiveSystemProxyForUrl('https://internal.corp.example/api', {
        platform: 'darwin',
        env: {},
        bypassCache: true,
        resolveElectronProxy: async () => undefined,
        execFileAsync: async () => ({ stdout: scutilStdout, stderr: '' }),
      });
      expect(bypassed).toBe(false);

      const injected = buildCliProxyEnv({ HTTPS_PROXY: 'http://user-explicit:8080' }, resolved);
      expect(injected.HTTPS_PROXY).toBeUndefined();
      expect(injected.HTTP_PROXY).toBe('socks5://127.0.0.1:7891');
      expect(injected.ALL_PROXY).toBe('socks5://127.0.0.1:7891');
      expect(injected.NO_PROXY).toContain('*.local');

      // model-protocols env ProxyAgent helper
      const proxyDispatcher = resolveProxyDispatcherForUrl('https://api.example.com/v1/models', {
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost,127.0.0.1' },
      });
      expect(proxyDispatcher).toBeDefined();
      expect(
        resolveProxyDispatcherForUrl('http://127.0.0.1:11434/v1/models', {
          env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost,127.0.0.1' },
        }),
      ).toBeUndefined();
    });

    it('routes mcp/scopedFetch via systemFetch when an active system proxy is detected while enforcing origin allowlist', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
      const scoped = createScopedMcpFetch(
        {
          allowedOrigins: ['https://mcp.example.com'],
          maxRedirectHops: 2,
          maxBodyBytes: 1024,
          requestTimeoutMs: 5000,
          hasActiveSystemProxy: async () => true,
        },
        systemFetch,
      );

      const res = await scoped('https://mcp.example.com/sse');
      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      // No pinned undici dispatcher attached when proxied through systemFetch
      const callInit = fetchSpy.mock.calls[0]?.[1] as
        | (RequestInit & { dispatcher?: unknown })
        | undefined;
      expect(callInit?.dispatcher).toBeUndefined();

      // Origin allowlist still blocks unauthorized origins even when proxy is active
      await expect(scoped('https://evil.example.net/steal')).rejects.toThrow(/origin/);
    });
  });

  describe('5. Antigravity darwin unlock, <104B Unix socket, catalog, sandbox group tracking, proxy, Mach-O OAuth', () => {
    it('generates <30B Unix domain socket paths under /tmp on darwin and covers all macOS install paths', async () => {
      const sockPath = withMockedPlatform('darwin', () =>
        bridgePipeName('12345678-1234-1234-1234-1234567890ab'),
      );
      expect(sockPath).toMatch(/^\/tmp\/cl-agy-[0-9a-f]{12}\.sock$/);
      expect(Buffer.byteLength(sockPath, 'utf8')).toBeLessThanOrEqual(30);
      expect(Buffer.byteLength(sockPath, 'utf8')).toBeLessThan(104);

      const darwinKnown = knownLocations('/Users/alice', 'darwin', {});
      expect(darwinKnown).toContain(
        path.join('/Users/alice', '.gemini', 'antigravity', 'bin', 'agy'),
      );
      expect(darwinKnown).toContain(path.join('/Users/alice', '.antigravity', 'bin', 'agy'));
      expect(darwinKnown).toContain('/Applications/Antigravity.app/Contents/Resources/app/bin/agy');

      const darwinDefaults = defaultAgyExecutableCandidates('darwin', {});
      expect(darwinDefaults).toContain(
        '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      );
      expect(
        darwinDefaults.some((p) => p.endsWith(path.join('.gemini', 'antigravity', 'bin', 'agy'))),
      ).toBe(true);
      expect(darwinDefaults.some((p) => p.endsWith(path.join('.antigravity', 'bin', 'agy')))).toBe(
        true,
      );

      // Antigravity proxy supports darwin + socks5://
      const proxy = await withMockedPlatformAsync('darwin', () =>
        resolveAntigravityOutboundProxy({
          env: {},
          allowSystemFallback: true,
          readNetConfig: () => ({ proxyMode: 'system', proxyUrl: '' }) as never,
          detectMacosProxy: async () => ({
            url: 'socks5://127.0.0.1:7891',
            protocol: 'socks5:',
            host: '127.0.0.1',
            port: 7891,
          }),
        }),
      );
      expect(proxy?.protocol).toBe('socks5:');
      const proxyEnv = await withMockedPlatformAsync('darwin', () =>
        resolveAntigravityProxyEnvironment({
          env: {},
          allowSystemFallback: true,
          readNetConfig: () => ({ proxyMode: 'system', proxyUrl: '' }) as never,
          detectMacosProxy: async () => proxy,
        }),
      );
      expect(proxyEnv.ALL_PROXY).toBe('socks5://127.0.0.1:7891');
      expect(proxyEnv.HTTPS_PROXY).toBe('socks5://127.0.0.1:7891');
    });

    it('probes pure standard ACP CLI capabilities on darwin without offline Mach-O pclntab or OAuth extraction', async () => {
      const dir = await makeTempDir('closure-darwin-acp-probe-');
      const fakeBin = path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
      await writeFile(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
      const caps = await probeAntigravityAcpCli(fakeBin, undefined, {
        execFile: async (_exe, args) => {
          if (args[0] === '--version') return { stdout: '1.5.14\n', stderr: '' };
          return {
            stdout: [
              'Usage: agy acp [flags]',
              '  --stdio',
              '  --gemini-dir string',
              '  --app-data-dir string',
              '  --include-default-customizations',
              '  --disable-telemetry',
              '  --log-file string',
              '  --sandbox',
              '  --login',
            ].join('\n'),
            stderr: '',
          };
        },
      });
      expect(caps).toBeDefined();
      expect(caps?.version).toBe('1.5.14');
      expect(caps?.supportsStdio).toBe(true);
      expect(caps?.supportsSandbox).toBe(true);
      expect(caps?.supportsLoginFlag).toBe(true);
      expect(caps?.logFileFlag).toBe('--log-file');
    });

    it('tracks POSIX sandbox child process group in activeChildGroups and cleans up via sendPosixSignalWithFallback', async () => {
      const home = await makeTempDir('closure-agy-sandbox-');
      const canonicalHome = await realpath(home);
      const fakeExe = path.join(canonicalHome, 'fake-agy');
      await writeFile(fakeExe, '#!/bin/sh\necho ok\n');
      await writeFile(
        path.join(canonicalHome, 'marker.json'),
        JSON.stringify({ pid: process.pid }),
      );

      const fakeProc = new EventEmitter() as EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
      fakeProc.pid = 54321;
      fakeProc.exitCode = null;
      fakeProc.signalCode = null;
      fakeProc.stdin = new PassThrough();
      fakeProc.stdout = new PassThrough();
      fakeProc.stderr = new PassThrough();
      fakeProc.kill = vi.fn();

      const killSignals: Array<{ pid: number; signal: string | number | undefined }> = [];
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        killSignals.push({ pid, signal });
        if (pid === -54321) {
          // Simulate EPERM on process group -> sendPosixSignalWithFallback falls back to single pid
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
        if (pid === 54321 && signal === 'SIGTERM') {
          fakeProc.signalCode = 'SIGTERM';
          setImmediate(() => fakeProc.emit('close', null, 'SIGTERM'));
        }
        return true;
      });

      let spawned = false;
      const controller = new AbortController();
      const { child, closed } = startAgyPosixSandboxProcess(
        {
          executable: fakeExe,
          sourceDigest: 'a'.repeat(64),
          args: ['--version'],
          cwd: canonicalHome,
          home: canonicalHome,
          environment: { HOME: canonicalHome },
          signal: controller.signal,
          deadlineMs: Date.now() + 10_000,
          generation: true,
          assertCurrent: async () => undefined,
        },
        {
          spawn: (() => {
            spawned = true;
            return fakeProc;
          }) as never,
          killGraceMs: 50,
        },
      );

      await vi.waitFor(() => expect(spawned).toBe(true));
      expect(
        activeChildGroups.list().some((e) => e.pid === 54321 && e.label === 'agy-posix-sandbox'),
      ).toBe(true);

      child.kill();
      await expect(closed).resolves.toBeUndefined();
      expect(activeChildGroups.list().some((e) => e.pid === 54321)).toBe(false);
      expect(killSignals).toEqual([
        { pid: -54321, signal: 'SIGTERM' },
        { pid: 54321, signal: 'SIGTERM' },
      ]);
      killSpy.mockRestore();
    });
  });

  describe('6. External MCP config read-only discovery & secret redaction', () => {
    it('scans macOS Claude Desktop / Cursor / Windsurf configs and strips all env secrets, args, and URL tokens', async () => {
      const files = new Map<string, string>([
        [
          '/Users/alice/Library/Application Support/Claude/claude_desktop_config.json',
          JSON.stringify({
            mcpServers: {
              github: {
                command: 'npx',
                args: ['-y', '@modelcontextprotocol/server-github', '--token=ghp_SECRET_ARG_LEAK'],
                env: {
                  GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_SUPER_SECRET_ENV_VALUE',
                  OPENAI_API_KEY: 'sk-SUPER_SECRET_KEY',
                },
              },
              remoteApi: {
                url: 'https://user:pass@mcp.corp.example/v1/sse?api_key=SECRET_QUERY_TOKEN#frag',
              },
            },
          }),
        ],
        [
          '/Users/alice/.cursor/mcp.json',
          JSON.stringify({
            mcpServers: {
              localDocs: {
                type: 'streamable-http',
                url: 'http://127.0.0.1:8787/mcp?token=SHOULD_STRIP',
              },
            },
          }),
        ],
      ]);

      const sources = await discoverExternalMcpConfigs({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: {},
        statFile: async (p) => {
          const content = files.get(p);
          return content !== undefined
            ? { isFile: true, isSymbolicLink: false, size: content.length }
            : null;
        },
        readFileUtf8: async (p) => files.get(p)!,
      });

      expect(sources).toHaveLength(3);
      const claude = sources.find((s) => s.sourceId === 'claude-desktop')!;
      expect(claude.exists).toBe(true);
      expect(claude.serverCount).toBe(2);
      expect(claude.serverNames).toEqual(['github', 'remoteApi']);
      expect(claude.servers).toEqual([
        { name: 'github', transport: 'stdio', command: 'npx' },
        { name: 'remoteApi', transport: 'sse', url: 'https://mcp.corp.example/v1/sse' },
      ]);

      const cursor = sources.find((s) => s.sourceId === 'cursor')!;
      expect(cursor.servers).toEqual([
        { name: 'localDocs', transport: 'streamable-http', url: 'http://127.0.0.1:8787/mcp' },
      ]);

      const windsurf = sources.find((s) => s.sourceId === 'windsurf')!;
      expect(windsurf.exists).toBe(false);
      expect(windsurf.serverCount).toBe(0);

      // Zero plaintext secrets anywhere in serialized IPC DTO
      const serialized = JSON.stringify(sources);
      expect(serialized).not.toContain('ghp_SUPER_SECRET_ENV_VALUE');
      expect(serialized).not.toContain('sk-SUPER_SECRET_KEY');
      expect(serialized).not.toContain('ghp_SECRET_ARG_LEAK');
      expect(serialized).not.toContain('SECRET_QUERY_TOKEN');
      expect(serialized).not.toContain('SHOULD_STRIP');
      expect(serialized).not.toContain('user:pass');

      expect(redactExternalMcpEnvKeys({ SECRET_A: 'val1', SECRET_B: 'val2' })).toEqual([
        'SECRET_A',
        'SECRET_B',
      ]);
      expect(sanitizeExternalMcpUrl('https://u:p@host.example/path?key=123')).toBe(
        'https://host.example/path',
      );
    });

    it('refuses symlinked external MCP config files', async () => {
      const sources = await discoverExternalMcpConfigs({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: {},
        statFile: async () => ({ isFile: false, isSymbolicLink: true, size: 128 }),
        readFileUtf8: async () => {
          throw new Error('must not read symlink');
        },
      });
      expect(sources.every((s) => s.error === 'symlink-refused' && s.serverCount === 0)).toBe(true);
    });
  });

  describe('7. Local loopback runtime probe & keyless allowlist (Ollama / LM Studio / ComfyUI)', () => {
    it('strictly allows keyless URLs only for loopback (127.0.0.1, localhost, ::1) over http/https', () => {
      expect(isLocalLoopbackProviderUrl('http://127.0.0.1:11434')).toBe(true);
      expect(isLocalLoopbackProviderUrl('http://127.0.0.1:1234/v1')).toBe(true);
      expect(isLocalLoopbackProviderUrl('http://localhost:11434/v1')).toBe(true);
      expect(isLocalLoopbackProviderUrl('http://[::1]:8080/v1')).toBe(true);
      expect(isLocalLoopbackProviderUrl('https://localhost:8443/v1')).toBe(true);

      expect(isLocalLoopbackProviderUrl('https://api.openai.com/v1')).toBe(false);
      expect(isLocalLoopbackProviderUrl('http://127.0.0.1.evil.com/v1')).toBe(false);
      expect(isLocalLoopbackProviderUrl('http://localhost.attacker.org/v1')).toBe(false);
      expect(isLocalLoopbackProviderUrl('http://192.168.1.50:11434')).toBe(false);
      expect(isLocalLoopbackProviderUrl('file:///etc/passwd')).toBe(false);
      expect(isLocalLoopbackProviderUrl('')).toBe(false);
    });

    it('probes Ollama, LM Studio, and ComfyUI concurrently with bounded timeout and fail-safe offline reporting', async () => {
      const probedUrls: string[] = [];
      const results = await probeLocalRuntimes({
        timeoutMs: 500,
        fetchFn: (async (input: RequestInfo | URL) => {
          const url = String(input);
          probedUrls.push(url);
          if (url === 'http://127.0.0.1:11434/api/tags') {
            return new Response(
              JSON.stringify({ models: [{ name: 'qwen2.5:14b' }, { name: 'llama3.3:8b' }] }),
              { status: 200 },
            );
          }
          if (url === 'http://127.0.0.1:1234/v1/models') {
            return new Response(
              JSON.stringify({ data: [{ id: 'mlx-community/Qwen2.5-7B-Instruct-4bit' }] }),
              { status: 200 },
            );
          }
          if (url === 'http://127.0.0.1:8188/system_stats') {
            throw Object.assign(new Error('ECONNREFUSED'), { name: 'TypeError' });
          }
          throw new Error(`Unexpected outbound URL: ${url}`);
        }) as typeof globalThis.fetch,
      });

      expect(probedUrls.sort()).toEqual([
        'http://127.0.0.1:11434/api/tags',
        'http://127.0.0.1:1234/v1/models',
        'http://127.0.0.1:8188/system_stats',
      ]);
      const ollama = results.find((r) => r.kind === 'ollama')!;
      expect(ollama.reachable).toBe(true);
      expect(ollama.models).toEqual(['qwen2.5:14b', 'llama3.3:8b']);

      const lmStudio = results.find((r) => r.kind === 'lm-studio')!;
      expect(lmStudio.reachable).toBe(true);
      expect(lmStudio.models).toEqual(['mlx-community/Qwen2.5-7B-Instruct-4bit']);

      const comfy = results.find((r) => r.label === 'ComfyUI')!;
      expect(comfy.reachable).toBe(false);
      expect(comfy.models).toEqual([]);
      expect(comfy.error).toBeDefined();
    });

    it('omits empty Authorization header when listing models against keyless loopback endpoints', async () => {
      const capturedHeaders: Record<string, string>[] = [];
      const customFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        capturedHeaders.push((init?.headers as Record<string, string>) ?? {});
        return new Response(JSON.stringify({ data: [{ id: 'qwen2.5:14b' }] }), { status: 200 });
      }) as typeof globalThis.fetch;

      const models = await listModels({
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434',
        apiKey: '',
        fetch: customFetch,
      });
      expect(models).toHaveLength(1);
      expect(models[0]?.id).toBe('qwen2.5:14b');
      expect(capturedHeaders[0]?.authorization).toBeUndefined();
    });

    it('passes real pi-ai auth checks for keyless loopback OpenAI/Anthropic models while stripping placeholder headers and still rejecting keyless remote hosts', async () => {
      const seenHeaders: Headers[] = [];
      const localOpenAiModel: ResolvedModel = {
        keyId: 'local-ollama',
        modelId: 'qwen2.5:14b',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        capability: 'text',
      };
      const openAiResp = await generatePiTextAttempt(
        localOpenAiModel,
        { model: 'qwen2.5:14b', messages: [{ role: 'user', content: 'hi' }] },
        {
          responseMode: 'json',
          fetch: (async (_url, init) => {
            seenHeaders.push(new Headers(init?.headers));
            return new Response(
              JSON.stringify({
                id: 'chatcmpl-local',
                object: 'chat.completion',
                created: 1,
                model: 'qwen2.5:14b',
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: 'local ok' },
                    finish_reason: 'stop',
                  },
                ],
                usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }) as typeof globalThis.fetch,
        },
      );
      expect(openAiResp.text).toBe('local ok');
      expect(seenHeaders[0]?.get('authorization')).toBeNull();

      const localAnthropicModel: ResolvedModel = {
        keyId: 'local-anthropic',
        modelId: 'claude-local',
        protocol: 'anthropic-compatible',
        baseUrl: 'http://localhost:1234',
        apiKey: '',
        capability: 'text',
      };
      const anthropicResp = await generatePiTextAttempt(
        localAnthropicModel,
        { model: 'claude-local', messages: [{ role: 'user', content: 'hi' }] },
        {
          responseMode: 'json',
          fetch: (async (_url, init) => {
            seenHeaders.push(new Headers(init?.headers));
            return new Response(
              JSON.stringify({
                id: 'msg_local',
                type: 'message',
                role: 'assistant',
                model: 'claude-local',
                content: [{ type: 'text', text: 'anthropic local ok' }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 4, output_tokens: 3 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }) as typeof globalThis.fetch,
        },
      );
      expect(anthropicResp.text).toBe('anthropic local ok');
      expect(seenHeaders[1]?.get('x-api-key')).toBeNull();

      // Remote non-loopback host with empty apiKey MUST still fail pi-ai auth
      const remoteNoKey: ResolvedModel = {
        keyId: 'remote-bad',
        modelId: 'gpt-4o-mini',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        capability: 'text',
      };
      await expect(
        generatePiTextAttempt(
          remoteNoKey,
          { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
          {
            responseMode: 'json',
            fetch: vi.fn() as unknown as typeof globalThis.fetch,
          },
        ),
      ).rejects.toThrow(/No API key/i);
    });

    it('omits empty Authorization header in generateEmbeddings and rerank for keyless loopback providers', async () => {
      const captured: Record<string, string>[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        captured.push((init?.headers as Record<string, string>) ?? {});
        if (String(url).endsWith('/embeddings')) {
          return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), {
          status: 200,
        });
      });

      const localModel: ResolvedModel = {
        keyId: 'local-embed',
        modelId: 'nomic-embed-text',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434',
        apiKey: '',
        capability: 'embedding',
      };
      const emb = await generateEmbeddings(localModel, { input: ['hello'] });
      expect(emb.embeddings).toEqual([[0.1, 0.2]]);
      const rr = await rerank(localModel, { query: 'q', documents: ['doc1'] });
      expect(rr.scores).toEqual([0.9]);
      expect(captured[0]?.authorization).toBeUndefined();
      expect(captured[1]?.authorization).toBeUndefined();
    });
  });

  describe('8. Review hardening regressions (P1-1, P1-4, P2-1, P2-2, P2-4, NIT-3)', () => {
    it('P1-1: wires setProtocolFetch(createPolicyProtocolFetch(...)) in main/index.ts and prioritizes custom undici dispatcher over protocolFetch/explicitFetch', async () => {
      const mainIndexSrc = await readFile(path.resolve(__dirname, '../main/index.ts'), 'utf8');
      expect(mainIndexSrc).toContain('setProtocolFetch');
      expect(mainIndexSrc).toMatch(
        /setProtocolFetch\(\s*createPolicyProtocolFetch\(\(\) => readModelConfigFromDisk\(\)\.requestTimeoutPolicy\),\s*\)/,
      );

      const globalSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ data: [{ id: 'via-global-dispatcher' }] }), {
          status: 200,
        }),
      );
      const protocolSpy = vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: 'via-protocol-fetch' }] }), { status: 200 }),
      );
      setProtocolFetch(protocolSpy as unknown as typeof globalThis.fetch);

      // Without insecure dispatcher: uses protocolFetchOverride
      const viaProtocol = await listModels({
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test',
      });
      expect(viaProtocol[0]?.id).toBe('via-protocol-fetch');
      expect(protocolSpy).toHaveBeenCalledTimes(1);
      expect(globalSpy).toHaveBeenCalledTimes(0);

      // With insecure: true (dispatcher set): MUST bypass protocolFetch/explicitFetch and use globalThis.fetch so undici honors dispatcher
      expect(getInsecureDispatcher()).toBeDefined();
      const viaDispatcher = await listModels({
        protocol: 'openai-compatible',
        baseUrl: 'https://selfsigned.example.com',
        apiKey: 'sk-test',
        insecure: true,
        fetch: protocolSpy as unknown as typeof globalThis.fetch,
      });
      expect(viaDispatcher[0]?.id).toBe('via-global-dispatcher');
      expect(globalSpy).toHaveBeenCalledTimes(1);
      expect(protocolSpy).toHaveBeenCalledTimes(1);
    });

    it('P1-4: matches bare IPv6 ::1 and bracketed [::1]:11434 in both matchesNoProxyHost and resolveProxyDispatcherForUrl', () => {
      expect(matchesNoProxyHost('::1', ['::1'])).toBe(true);
      expect(matchesNoProxyHost('[::1]', ['::1'])).toBe(true);
      expect(matchesNoProxyHost('::1', ['[::1]:11434'])).toBe(true);
      expect(matchesNoProxyHost('::1', ['localhost:11434'])).toBe(false);
      expect(matchesNoProxyHost('localhost', ['localhost:11434'])).toBe(true);

      expect(
        resolveProxyDispatcherForUrl('http://[::1]:11434/v1/models', {
          env: { HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '::1' },
        }),
      ).toBeUndefined();
      expect(
        resolveProxyDispatcherForUrl('http://[::1]:11434/v1/models', {
          env: { HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '[::1]:11434' },
        }),
      ).toBeUndefined();
      expect(
        resolveProxyDispatcherForUrl('https://remote.example.com/v1/models', {
          env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '::1' },
        }),
      ).toBeDefined();
    });

    it('P2-2: hasActiveSystemProxyForUrl trusts authoritative Electron DIRECT over stale ambient HTTP_PROXY env', async () => {
      const directResult = await hasActiveSystemProxyForUrl('https://mcp.example.com/sse', {
        platform: 'darwin',
        env: { HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890' },
        resolveElectronProxy: async () => 'DIRECT',
      });
      expect(directResult).toBe(false);

      const proxiedResult = await hasActiveSystemProxyForUrl('https://mcp.example.com/sse', {
        platform: 'darwin',
        env: {},
        resolveElectronProxy: async () => 'PROXY 127.0.0.1:7890; DIRECT',
      });
      expect(proxiedResult).toBe(true);
    });

    it('detects alternate --cli-log-file flag via public ACP help probe without inspecting binary bytes', async () => {
      const dir = await makeTempDir('closure-darwin-acp-cli-log-');
      const fakeBin = path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
      // Arbitrary binary contents (never parsed as Mach-O or pclntab).
      await writeFile(fakeBin, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x01, 0x02, 0x03]));
      const caps = await probeAntigravityAcpCli(fakeBin, undefined, {
        execFile: async (_exe, args) => {
          if (args[0] === '--version') return { stdout: '2.1.0\n', stderr: '' };
          return {
            stdout:
              'Agent Client Protocol\n  --stdio\n  --gemini-dir string\n  --cli-log-file string\n',
            stderr: '',
          };
        },
      });
      expect(caps).toBeDefined();
      expect(caps?.version).toBe('2.1.0');
      expect(caps?.supportsLogFile).toBe(true);
      expect(caps?.logFileFlag).toBe('--cli-log-file');
    });

    it('P2-1 & NIT-3: tightens POSIX Unix socket permissions to 0o600 and rejects untrusted SHELL directories outside /etc/shells and standard prefixes', async () => {
      const agyBridgeSrc = await readFile(
        path.resolve(__dirname, '../main/ipc/agyBridge.ts'),
        'utf8',
      );
      const agyLaunchSrc = await readFile(
        path.resolve(
          __dirname,
          '../../../../../packages/pi-runtime-host/src/runtime/cliBridge/antigravityLaunch.ts',
        ),
        'utf8',
      );
      expect(agyBridgeSrc).toContain('chmodSync(record.pipeName, 0o600)');
      expect(agyLaunchSrc).toContain('chmodSync(name, 0o600)');

      const calledShells: string[] = [];
      await hydrateDarwinProcessPath(
        { timeoutMs: 2_000 },
        {
          homeDir: '/Users/alice',
          env: { PATH: '/usr/bin:/bin', SHELL: '/tmp/zsh', HOME: '/Users/alice' },
          isFileFn: async () => true,
          readFileFn: async () => '/bin/zsh\n/bin/bash\n',
          execFileFn: async (file) => {
            calledShells.push(file);
            return {
              stdout: '__CLOSURE_PATH_START__/opt/homebrew/bin:/usr/bin__CLOSURE_PATH_END__',
              stderr: '',
            };
          },
        },
      );
      expect(calledShells).toEqual(['/bin/zsh']);

      const allowedShells: string[] = [];
      await hydrateDarwinProcessPath(
        { timeoutMs: 2_000 },
        {
          homeDir: '/Users/alice',
          env: { PATH: '/usr/bin:/bin', SHELL: '/opt/homebrew/bin/fish', HOME: '/Users/alice' },
          isFileFn: async () => true,
          readFileFn: async () => '/bin/zsh\n',
          execFileFn: async (file) => {
            allowedShells.push(file);
            return {
              stdout: '__CLOSURE_PATH_START__/opt/homebrew/bin:/usr/bin__CLOSURE_PATH_END__',
              stderr: '',
            };
          },
        },
      );
      expect(allowedShells).toEqual(['/opt/homebrew/bin/fish']);
    });
  });
});
