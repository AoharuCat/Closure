import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCliProxyEnvOverlay,
  buildExternalOpenCommandForPlatform,
  createDarwinPlatformAdapter,
  createHostPlatformAdapter,
  createLinuxPlatformAdapter,
  createWin32PlatformAdapter,
  getHostPlatformAdapter,
  matchesNoProxyHost,
  parseElectronResolveProxyResult,
  registerHostPlatformAdapter,
  resetHostPlatformAdapterForTest,
  sanitizeProxyUrl,
} from '@closure/shell-core/platform/adapter';
import {
  parsePathHelperOutput,
  parseScutilProxyOutput,
  resetDarwinShellAndProxyCacheForTest,
} from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import { parseDarwinVisionOcrOutput } from '@closure/shell-core/platform/adapter/darwin/visionAndMetal';
import {
  parseGnomeGsettingsProxy,
  parseKdeKioslavercProxy,
  parseLinuxShellEnvOutput,
  resetLinuxShellAndProxyCacheForTest,
} from '@closure/shell-core/platform/adapter/linux/shellAndProxy';
import {
  LINUX_UDS_MAX_PATH_BYTES,
  parseLinuxProcCmdline,
  parseLinuxProcStat,
} from '@closure/shell-core/platform/adapter/linux/udsAndProc';
import {
  normalizeLinuxTesseractOcrText,
  parseTesseractLanguagesOutput,
} from '@closure/shell-core/platform/adapter/linux/vulkanAndOcr';
import { normalizeWindowsOcrText } from '@closure/shell-core/platform/adapter/win32/aclAndOcr';
import {
  parseWinInetProxyServer,
  parseWindowsRegDefaultValue,
  resetWin32ProxyCacheForTest,
} from '@closure/shell-core/platform/adapter/win32/proxyAndReg';

const __filename = fileURLToPath(import.meta.url);
const SHELL_ROOT = path.resolve(path.dirname(__filename), '../..');
const SHELL_CORE_SRC = path.resolve(SHELL_ROOT, '../../../../packages/shell-core/src');
const ADAPTER_ROOT = path.join(SHELL_CORE_SRC, 'platform', 'adapter');
const FOUR_CORE_PORTS = [
  path.join(SHELL_CORE_SRC, 'core', 'hostPathsPort.ts'),
  path.join(SHELL_CORE_SRC, 'core', 'notifyUiPort.ts'),
  path.join(SHELL_CORE_SRC, 'core', 'mediaHostPort.ts'),
  path.join(SHELL_CORE_SRC, 'core', 'frameGuardPort.ts'),
];

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

function findElectronImportsViaAst(filePath: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const violations: string[] = [];
  const isElectronSpec = (spec: string) => spec === 'electron' || spec.startsWith('electron/');

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isElectronSpec(node.moduleSpecifier.text)
    ) {
      violations.push(`static-import-or-export:${node.moduleSpecifier.text}`);
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      if (isElectronSpec(node.argument.literal.text)) {
        violations.push(`import-type:${node.argument.literal.text}`);
      }
    }
    if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0];
      if (arg0 && ts.isStringLiteral(arg0) && isElectronSpec(arg0.text)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          violations.push(`dynamic-import:${arg0.text}`);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          violations.push(`require:${arg0.text}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

describe('HostPlatformAdapter contract & static zero-Electron invariants', () => {
  afterEach(() => {
    resetHostPlatformAdapterForTest();
    resetWin32ProxyCacheForTest();
    resetDarwinShellAndProxyCacheForTest();
    resetLinuxShellAndProxyCacheForTest();
  });

  it('enforces ZERO electron imports (AST + regex) across adapter/** and all 4 new core ports', () => {
    const adapterFiles = collectTsFiles(ADAPTER_ROOT);
    expect(adapterFiles.length).toBeGreaterThanOrEqual(12);

    const auditedFiles = [...adapterFiles, ...FOUR_CORE_PORTS];
    const electronLiteralRe = /(?:from|import|require)\s*\(?\s*['"]electron(?:\/[^'"]*)?['"]/g;

    for (const filePath of auditedFiles) {
      const content = readFileSync(filePath, 'utf8');
      const astHits = findElectronImportsViaAst(filePath, content);
      expect(astHits, `AST electron import detected in ${filePath}`).toEqual([]);
      const regexHits = content.match(electronLiteralRe) ?? [];
      expect(regexHits, `Regex electron import detected in ${filePath}`).toEqual([]);
    }
  });

  it('enforces Rule 10 line ceiling (<= 480 lines) across all new production files', () => {
    const files = [
      ...collectTsFiles(ADAPTER_ROOT),
      path.join(SHELL_ROOT, 'main', 'platform', 'electronUiBindings.ts'),
      ...FOUR_CORE_PORTS,
    ];
    for (const filePath of files) {
      expect(statSync(filePath).isFile()).toBe(true);
      const lines = readFileSync(filePath, 'utf8').split('\n').length;
      expect(
        lines,
        `${path.relative(SHELL_ROOT, filePath)} exceeded 480 lines (${lines})`,
      ).toBeLessThanOrEqual(480);
    }
  });

  it('routes factory & singleton registry across win32 / darwin / linux / headless', () => {
    const win = createHostPlatformAdapter({ platform: 'win32', arch: 'x64' });
    const mac = createHostPlatformAdapter({ platform: 'darwin', arch: 'arm64' });
    const lin = createHostPlatformAdapter({ platform: 'linux', arch: 'x64' });
    const headless = createHostPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      hostMode: 'headless-server',
    });

    expect(win.platform).toBe('win32');
    expect(win.process.isDetachedGroupSupported()).toBe(false);
    expect(mac.platform).toBe('darwin');
    expect(mac.process.isDetachedGroupSupported()).toBe(true);
    expect(lin.platform).toBe('linux');
    expect(lin.process.isDetachedGroupSupported()).toBe(true);
    expect(headless.hostMode).toBe('headless-server');

    registerHostPlatformAdapter(mac);
    expect(getHostPlatformAdapter()).toBe(mac);
    resetHostPlatformAdapterForTest();
    expect(getHostPlatformAdapter()).not.toBe(mac);
  });

  it('matches NO_PROXY patterns including IPv4, wildcards, bare IPv6 ::1, and [::1]:port', () => {
    const noProxy = [
      'localhost',
      '127.0.0.1',
      '::1',
      '[::1]:11434',
      '*.internal.local',
      '.corp.test',
    ];
    expect(matchesNoProxyHost('localhost', noProxy)).toBe(true);
    expect(matchesNoProxyHost('::1', noProxy)).toBe(true);
    expect(matchesNoProxyHost('[::1]', noProxy)).toBe(true);
    expect(matchesNoProxyHost('api.internal.local', noProxy)).toBe(true);
    expect(matchesNoProxyHost('internal.local', noProxy)).toBe(true);
    expect(matchesNoProxyHost('sub.corp.test', noProxy)).toBe(true);
    expect(matchesNoProxyHost('api.openai.com', noProxy)).toBe(false);
    expect(matchesNoProxyHost('example.org', ['*'])).toBe(true);

    expect(sanitizeProxyUrl('http://[::1]:7890')?.url).toBe('http://[::1]:7890');
    expect(parseElectronResolveProxyResult('PROXY 127.0.0.1:7890; DIRECT')?.url).toBe(
      'http://127.0.0.1:7890',
    );
    expect(parseElectronResolveProxyResult('DIRECT')).toBeUndefined();

    const overlay = buildCliProxyEnvOverlay(
      { HTTP_PROXY: 'http://existing:8080' },
      {
        url: 'socks5://127.0.0.1:1080',
        protocol: 'socks5:',
        host: '127.0.0.1',
        port: 1080,
        noProxy: ['::1', 'localhost'],
        source: 'env',
      },
    );
    expect(overlay.HTTP_PROXY).toBeUndefined();
    expect(overlay.HTTPS_PROXY).toBe('socks5://127.0.0.1:1080');
    expect(overlay.ALL_PROXY).toBe('socks5://127.0.0.1:1080');
    expect(overlay.NO_PROXY).toBe('::1,localhost');
  });

  it('validates Win32 adapter proxy, App Paths browsers, inference routing, OCR, and external open', async () => {
    expect(parseWinInetProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891')?.url).toBe(
      'http://127.0.0.1:7891',
    );
    expect(
      parseWindowsRegDefaultValue(
        '    (Default)    REG_SZ    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"',
      ),
    ).toBe('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    expect(normalizeWindowsOcrText('\uFEFF中 文 测 试 Hello World')).toBe('中文测试 Hello World');
    expect(buildExternalOpenCommandForPlatform('https://example.com', 'win32')).toEqual({
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', 'https://example.com'],
    });

    const adapter = createWin32PlatformAdapter({
      arch: 'x64',
      env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
      proxyAndRegDeps: {
        execFileFn: vi.fn(async (_file, args) => {
          if (args.includes('/ve')) {
            return {
              stdout: '    (Default)    REG_SZ    "C:\\Browsers\\chrome.exe"\n',
              stderr: '',
            };
          }
          return {
            stdout: [
              '    ProxyEnable    REG_DWORD    0x1',
              '    ProxyServer    REG_SZ    127.0.0.1:7890',
              '    ProxyOverride    REG_SZ    localhost;::1;<local>',
            ].join('\r\n'),
            stderr: '',
          };
        }),
        probeLoopbackFn: vi.fn(async () => true),
        isRegularFileFn: vi.fn(async (p) => p === 'C:\\Browsers\\chrome.exe'),
      },
      aclAndOcrDeps: {
        execFileFn: vi.fn(async () => ({ stdout: 'zh-Hans-CN\nen-US\n', stderr: '' })),
      },
    });

    expect(adapter.filesystem.isCaseInsensitiveVolumeSync('C:\\Work')).toBe(true);
    expect(adapter.filesystem.buildBridgeSocketPath('abc')).toBe('\\\\.\\pipe\\closure-abc');
    expect(adapter.computeBackend.resolveInferenceRouting('x64').llamaBackend).toBe('cuda');
    expect(adapter.computeBackend.resolveInferenceRouting('arm64').llamaBackend).toBe('cpu');

    const proxy = await adapter.shellEnv.resolveSystemProxy('https://api.openai.com', {
      env: {},
      bypassCache: true,
    });
    expect(proxy).toMatchObject({ url: 'http://127.0.0.1:7890', source: 'wininet' });
    const bypassed = await adapter.shellEnv.resolveSystemProxy('http://[::1]:11434', {
      env: {},
      bypassCache: true,
    });
    expect(bypassed).toBeUndefined();

    const browsers = await adapter.shellEnv.queryInstalledBrowsers();
    expect(browsers.some((b) => b.path === 'C:\\Browsers\\chrome.exe')).toBe(true);

    const ocrCap = await adapter.computeBackend.probeNativeOcrCapability();
    expect(ocrCap.status).toBe('ready');
    expect(ocrCap.backend).toBe('windows-winrt');
  });

  it('validates Darwin adapter scutil, path_helper, quarantine, Keychain, APFS, Metal & Vision OCR', async () => {
    expect(parsePathHelperOutput('PATH="/usr/local/bin:/usr/bin:/bin"; export PATH;')).toBe(
      '/usr/local/bin:/usr/bin:/bin',
    );
    const parsedScutil = parseScutilProxyOutput(`
      <dictionary> {
        HTTPEnable : 1
        HTTPProxy : 127.0.0.1
        HTTPPort : 7890
        ExceptionsList : <array> {
          0 : *.local
          1 : ::1
        }
      }
    `);
    expect(parsedScutil.httpProxy).toBe('http://127.0.0.1:7890');
    expect(parsedScutil.exceptionsList).toEqual(['*.local', '::1']);
    expect(parseDarwinVisionOcrOutput('{"lines":["第一行","Second Line"]}')).toBe(
      '第一行\nSecond Line',
    );

    const adapter = createDarwinPlatformAdapter({
      arch: 'arm64',
      env: { HOME: '/opt/mock-darwin-home', PATH: '/usr/bin:/bin' },
      shellAndProxyDeps: {
        execFileFn: vi.fn(async (file) => {
          if (file === '/usr/bin/xattr') {
            return { stdout: '0081;65f0;Safari;UUID\n', stderr: '' };
          }
          if (file === '/usr/sbin/scutil') {
            return {
              stdout: 'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n',
              stderr: '',
            };
          }
          return { stdout: '', stderr: '' };
        }),
      },
      keychainAndPathDeps: {
        execFileFn: vi.fn(async () => ({
          stdout: JSON.stringify({
            claudeAiOauth: { accessToken: 'tok-live', expiresAt: Date.now() + 60_000 },
          }),
          stderr: '',
        })),
      },
      visionAndMetalDeps: {
        existsSyncFn: (p) => p.endsWith('default.metallib'),
        readdirSyncFn: () => [],
        tmpdirFn: () => '/var/folders/tmp',
      },
    });

    expect(adapter.filesystem.isSystemRootSymlinkAlias('/tmp/foo', '/private/tmp/foo')).toBe(true);
    expect(adapter.filesystem.isSystemRootSymlinkAlias('/opt/dir-a', '/opt/dir-b')).toBe(false);
    expect(adapter.filesystem.resolveExtractedFileMode(0o4755)).toBe(0o755);
    expect(adapter.filesystem.resolveExtractedFileMode(0o644)).toBeUndefined();

    const armRouting = adapter.computeBackend.resolveInferenceRouting('arm64');
    expect(armRouting.llamaBackend).toBe('metal');
    expect(armRouting.llamaGpuLayers).toBe(99);
    const x64Routing = adapter.computeBackend.resolveInferenceRouting('x64');
    expect(x64Routing.llamaBackend).toBe('cpu');
    expect(x64Routing.llamaGpuLayers).toBe(0);

    const llamaEnv = adapter.computeBackend.buildLlamaSpawnEnv({}, '/opt/closure/runtime');
    expect(llamaEnv.TMPDIR).toBe('/var/folders/tmp');
    expect(llamaEnv.DYLD_FALLBACK_LIBRARY_PATH).toBe('/opt/closure/runtime');
    expect(llamaEnv.GGML_METAL_PATH_RESOURCES).toBe('/opt/closure/runtime');

    const q = await adapter.shellEnv.inspectQuarantine('/opt/bin/yt-dlp');
    expect(q.quarantined).toBe(true);
    expect(q.command).toContain('xattr -dr com.apple.quarantine');

    const kc = await adapter.credentials.probeExternalCliCredentials('claude-code');
    expect(kc).toMatchObject({ tool: 'claude-code', found: true, expired: false });

    const macProxy = await adapter.shellEnv.resolveSystemProxy('https://api.anthropic.com', {
      env: {},
      bypassCache: true,
    });
    expect(macProxy).toMatchObject({ url: 'http://127.0.0.1:7890', source: 'scutil' });

    const shortSock = createDarwinPlatformAdapter({
      tmpDir: '/tmp',
    }).filesystem.buildBridgeSocketPath('p1');
    expect(shortSock).toMatch(/^\/tmp\/closure-[0-9a-f]{12}\.sock$/);

    const deepTmp =
      '/private/var/folders/td/609dj45d7gl546wl1mn7dsbh0000gn/T/closure-very-deep-profile-dir/tmp';
    const fbSock = createDarwinPlatformAdapter({
      tmpDir: deepTmp,
    }).filesystem.buildBridgeSocketPath('p2');
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : 'darwin';
    expect(fbSock).toMatch(new RegExp(`^/tmp/cl-${expectedUid}/closure-[0-9a-f]{12}\\.sock$`));
    expect(Buffer.byteLength(fbSock, 'utf8')).toBeLessThanOrEqual(103);
    if (process.platform !== 'win32') {
      const fbDirStat = lstatSync(path.posix.dirname(fbSock));
      expect(fbDirStat.isDirectory() && !fbDirStat.isSymbolicLink()).toBe(true);
      expect(fbDirStat.mode & 0o777).toBe(0o700);
      if (typeof process.getuid === 'function') expect(fbDirStat.uid).toBe(process.getuid());
    }
  });

  it.skipIf(process.platform === 'win32')(
    'Darwin sweepStaleSockets canonicalizes symlink aliases, skips non-sockets & keeps active sockets alive',
    async () => {
      const root = mkdtempSync(path.join('/tmp', 'cl-uds-'));
      const realDir = path.join(root, 'r');
      const linkDir = path.join(root, 'l');
      const server = net.createServer();
      try {
        mkdirSync(realDir, { mode: 0o700 });
        symlinkSync(realDir, linkDir);
        const adapter = createDarwinPlatformAdapter({ tmpDir: linkDir });
        const activeSock = path.join(realDir, 'closure-aaaaaaaaaaaa.sock');
        const regularFile = path.join(realDir, 'closure-bbbbbbbbbbbb.sock');
        writeFileSync(regularFile, 'not-a-socket');
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => reject(err);
          server.once('error', onError);
          server.listen(activeSock, () => {
            server.off('error', onError);
            resolve();
          });
        });
        const removed = adapter.filesystem.sweepStaleSockets(new Set([activeSock]));
        expect(removed).toEqual([]);
        expect(adapter.filesystem.cleanupSocketFile(regularFile)).toBe(false);
        expect(statSync(activeSock).isSocket()).toBe(true);
        expect(statSync(regularFile).isFile()).toBe(true);
      } finally {
        if (server.listening) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('validates Linux adapter procfs, proxy parsers, Vulkan precheck, strict keyring allowlist & Tesseract', async () => {
    expect(
      parseGnomeGsettingsProxy(
        "org.gnome.system.proxy mode 'manual'\norg.gnome.system.proxy.https host '127.0.0.1'\norg.gnome.system.proxy.https port 7890\n",
      ),
    ).toBe('http://127.0.0.1:7890');
    expect(
      parseKdeKioslavercProxy('[Proxy Settings]\nProxyType=1\nhttpsProxy=http://127.0.0.1 7891\n'),
    ).toBe('http://127.0.0.1:7891');
    expect(
      parseLinuxShellEnvOutput(
        'noise\n__S__\nPATH=/custom/bin:/usr/bin\0HTTP_PROXY=http://127.0.0.1:7890\0BAD=() { echo hi; }\n__E__\n',
        '__S__',
        '__E__',
      ),
    ).toEqual({ PATH: '/custom/bin:/usr/bin', HTTP_PROXY: 'http://127.0.0.1:7890' });

    const parsedStat = parseLinuxProcStat(
      '1234 (node (worker)) S 100 1234 1234 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 54321 0 0',
    );
    expect(parsedStat).toMatchObject({ pid: 1234, comm: 'node (worker)', parentPid: 100 });
    expect(parseLinuxProcCmdline('/usr/bin/node\0server.js\0--marker=ok\0')).toEqual({
      commandLine: '/usr/bin/node server.js --marker=ok',
      executableName: 'node',
    });
    expect(
      parseTesseractLanguagesOutput('List of available languages (2):\nchi_sim\neng\n'),
    ).toEqual(['chi_sim', 'eng']);
    expect(normalizeLinuxTesseractOcrText('测 试 文 本\fhello world')).toBe(
      '测试文本\nhello world',
    );

    const weakBackend = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString('utf8'),
      getSelectedStorageBackend: () => 'basic_text',
    };
    const strongBackend = {
      ...weakBackend,
      getSelectedStorageBackend: () => 'gnome_libsecret',
    };

    const linuxAdapter = createLinuxPlatformAdapter({
      arch: 'x64',
      env: { DISPLAY: ':0' },
      vulkanAndOcrDeps: {
        icdDirs: ['/usr/share/vulkan/icd.d'],
        libVulkanPaths: ['/usr/lib/x86_64-linux-gnu/libvulkan.so.1'],
        readdirSyncFn: () => ['nvidia_icd.json'],
        statSyncFn: () => ({ isFile: () => true }),
        accessSyncFn: () => undefined,
        isExecutableFileFn: async (p) => p === '/usr/bin/tesseract',
        execFileFn: async () => ({
          stdout: 'List of available languages:\nchi_sim\neng\n',
          stderr: '',
        }),
      },
    });

    expect(linuxAdapter.filesystem.isCaseInsensitiveVolumeSync('/srv/mock/proj')).toBe(false);
    expect(linuxAdapter.computeBackend.probeVulkanAvailability().available).toBe(true);
    expect(linuxAdapter.computeBackend.resolveInferenceRouting('x64').llamaBackend).toBe('vulkan');
    expect(linuxAdapter.computeBackend.resolveInferenceRouting('x64').llamaGpuLayers).toBe(99);
    expect(LINUX_UDS_MAX_PATH_BYTES).toBe(104);

    const weakDiag = linuxAdapter.credentials.probeKeyEncryptionDiagnostics({
      storage: weakBackend,
      env: { DISPLAY: ':0' },
    });
    expect(weakDiag.available).toBe(false);
    expect(weakDiag.reason).toBe('weak-linux-backend');
    expect(weakDiag.remediationCode).toBe('linux-keyring-unlock-required');

    const headlessDiag = linuxAdapter.credentials.probeKeyEncryptionDiagnostics({
      storage: weakBackend,
      env: {},
    });
    expect(headlessDiag.available).toBe(false);
    expect(headlessDiag.remediationCode).toBe('linux-headless-session-only');

    const strongDiag = linuxAdapter.credentials.probeKeyEncryptionDiagnostics({
      storage: strongBackend,
      env: { DISPLAY: ':0' },
    });
    expect(strongDiag).toMatchObject({
      available: true,
      backend: 'gnome_libsecret',
      remediationCode: 'none',
    });

    const tessCap = await linuxAdapter.computeBackend.probeNativeOcrCapability();
    expect(tessCap).toMatchObject({ status: 'ready', backend: 'linux-tesseract' });
  });
});
