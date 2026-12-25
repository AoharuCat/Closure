import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { chmodSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { defaultAgyPoolDeps } from '@closure/model-protocols';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import {
  resolveAgyDisableAutoUpdate,
  sanitizeAgyProxyEnvironment,
  sanitizeAgySslCertPath,
} from '@closure/model-protocols/antigravityCli/nativeProtocol';
import {
  buildLinuxBridgeSocketPath,
  cleanupLinuxUdsSocketFile,
  secureLinuxUdsSocketFile,
} from '@closure/shell-core/platform/adapter/linux/udsAndProc';
import { qualifyInstalledAntigravityAcp } from './antigravityAcpQualification';
import { resolveAntigravityProxyEnvironment } from './antigravityProxy';
import {
  attestAgyRuntimeAttributes,
  initializeAgyRuntimeDirectory,
  startAgyRestrictedProcess,
  type AgyRestrictedPermit,
} from './antigravityRestrictedLaunch';
import { prepareAgyMcpRuntime, type AgyMcpRuntime } from './antigravityMcpRuntime';
import {
  bindAgyNativeRuntimeRelease,
  createAgyRuntimeReleaseAudit,
  invalidateAgyRuntimeRelease,
  retireAgyNativeReleasePermit,
  retireAgyRuntimeReleaseAudits,
} from './agyRuntimeReleaseGuard';

type SpawnCli = ReturnType<typeof defaultAgyPoolDeps>['spawn'];
type Child = ReturnType<SpawnCli>;
type NativePermit = {
  signal: AbortSignal;
  deadlineMs: number;
  modelId?: string;
  endpoint?: string;
  assertCurrent(): Promise<void>;
};
type PipeProof = { readonly name: string; assertCurrent(): Promise<void> };
type RuntimeProof = NonNullable<AgyRestrictedPermit['runtime']>;
type McpProof = { readonly path: string; assertCurrent(): Promise<void> };
type LaunchStatIdentity = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

const SUPPORTED_LAUNCH_PLATFORMS = new Set<NodeJS.Platform>(['win32', 'darwin', 'linux']);
const SUPPORTED_LAUNCH_ARCHES = new Set<string>(['x64', 'arm64']);
const SMALL_SOURCE_REHASH_THRESHOLD_BYTES = 65_536n;

const profiles = new Map<
  string,
  {
    lease: AgyQualifiedLaunch;
    permit: NativePermit;
    consumed: boolean;
    pipe?: PipeProof;
    runtime?: RuntimeProof;
  }
>();
const workingDirectories = new Map<string, string>();
/** Only the installed pool's newly created cwd is claimed; never a project root. */
export async function claimAgyOwnedWorkingDirectory(directory: string): Promise<string> {
  const canonical = await fs.realpath(directory),
    stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.readdir(canonical)).length)
    fail('working-directory-not-fresh');
  const marker = JSON.stringify({ pid: process.pid, marker: randomUUID() });
  await fs.writeFile(path.join(canonical, 'marker.json'), marker, { flag: 'wx', mode: 0o600 });
  workingDirectories.set(key(canonical), marker);
  return canonical;
}
export function releaseAgyOwnedWorkingDirectory(directory: string): void {
  workingDirectories.delete(key(directory));
}
const contracts = new Set<string>();
const qualifiedConstruction = Symbol('main-qualified-agy-launch');
const key = (home: string) => foldPathForDenyOrKey(path.resolve(home));
function fail(reason: string): never {
  throw new Error(`cli-native-launch-${reason}`);
}
const cancelled = () => new DOMException('CLI turn cancelled', 'AbortError');

/** Owned environment. Credential isolation is the mandatory OS token boundary. */
export function agyOwnedEnvironment(
  home: string,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [
    'SystemDrive',
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'PATH',
    'PATHEXT',
    'PROCESSOR_ARCHITECTURE',
    'LANG',
    'LC_ALL',
  ]) {
    if (source[name] !== undefined) env[name] = source[name]!;
  }
  const sslCertFile = sanitizeAgySslCertPath(source.SSL_CERT_FILE);
  const sslCertDir = sanitizeAgySslCertPath(source.SSL_CERT_DIR);
  if (sslCertFile) env.SSL_CERT_FILE = sslCertFile;
  if (sslCertDir) env.SSL_CERT_DIR = sslCertDir;
  const tempDir = path.join(home, 'temp');
  return {
    ...env,
    ...sanitizeAgyProxyEnvironment(source),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    XDG_CONFIG_HOME: path.join(home, 'xdg', 'config'),
    XDG_CACHE_HOME: path.join(home, 'xdg', 'cache'),
    XDG_DATA_HOME: path.join(home, 'xdg', 'data'),
    HOMEDRIVE: path.parse(home).root.replace(/[\\/]$/, ''),
    HOMEPATH: home.slice(Math.max(0, path.parse(home).root.length - 1)),
    NO_COLOR: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: resolveAgyDisableAutoUpdate(source),
  };
}

export const AGY_METADATA_EMPTY_MODEL_PROVIDER_ARGS = [
  '--settings',
  '{"modelProvider":""}',
  'models',
] as const;

function isAllowedMetadataArgs(args: readonly string[]): boolean {
  if (args.length === 1) {
    return args[0] === 'models' || args[0] === '--version' || args[0] === '--help';
  }
  return (
    args.length === 3 &&
    args[0] === AGY_METADATA_EMPTY_MODEL_PROVIDER_ARGS[0] &&
    args[1] === AGY_METADATA_EMPTY_MODEL_PROVIDER_ARGS[1] &&
    args[2] === AGY_METADATA_EMPTY_MODEL_PROVIDER_ARGS[2]
  );
}

async function captureAgyLaunchSource(executable: string, signal?: AbortSignal) {
  if (signal?.aborted) throw cancelled();
  const canonical = await fs.realpath(executable),
    stat = await fs.lstat(canonical, { bigint: true });
  if (
    !SUPPORTED_LAUNCH_PLATFORMS.has(process.platform) ||
    !SUPPORTED_LAUNCH_ARCHES.has(process.arch) ||
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > BigInt(256 * 1024 * 1024)
  )
    fail('source-unqualified');
  const bytes = await fs.readFile(canonical),
    digest = createHash('sha256').update(bytes).digest('hex');
  if (signal?.aborted) throw cancelled();
  return { canonical, stat, bytes, digest };
}

/** No binary decompilation; qualifies via public CLI probe before launching. */
export async function prepareAgyLaunch(
  executable: string,
  signal?: AbortSignal,
): Promise<AgyQualifiedLaunch> {
  const { canonical, stat, digest } = await captureAgyLaunchSource(executable, signal);
  if (!contracts.has(digest)) {
    const qualified = await qualifyInstalledAntigravityAcp(canonical, signal);
    if (qualified.toolIsolation !== 'verified') fail('source-unqualified');
    if (contracts.size >= 8) contracts.delete(contracts.values().next().value!);
    contracts.add(digest);
  }
  if (signal?.aborted) throw cancelled();
  return new AgyQualifiedLaunch(
    canonical,
    digest,
    {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    },
    signal,
    qualifiedConstruction,
  );
}

/** Public metadata admission uses public CLI probing (zero binary scanning). */
export async function prepareAgyMetadataLaunch(
  executable: string,
  signal?: AbortSignal,
): Promise<AgyMetadataLaunch> {
  const { canonical, stat, digest } = await captureAgyLaunchSource(executable, signal);
  const qualified = await qualifyInstalledAntigravityAcp(canonical, signal);
  if (qualified.toolIsolation !== 'verified') fail('metadata-source-unqualified');
  return new AgyQualifiedLaunch(
    canonical,
    digest,
    {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    },
    signal,
    qualifiedConstruction,
    true,
  );
}

/** Only metadata and the existing authentication/lifetime binding are exposed. */
export type AgyMetadataLaunch = Pick<
  AgyQualifiedLaunch,
  | 'executable'
  | 'sourceDigest'
  | 'assertCurrent'
  | 'metadataCommand'
  | 'bindAuthentication'
  | 'close'
>;

/** Main-only capability; no token, fingerprint or object crosses IPC/history. */
export class AgyQualifiedLaunch {
  private readonly lifetime = new AbortController();
  private readonly children = new Set<{ child: Child; closed: Promise<void> }>();
  private readonly audits = new Set<Promise<void>>();
  private readonly homes = new Set<string>();
  private readonly unprovedRuntimeHomes = new Set<string>();
  private native?: NativePermit;
  private metadata?: { directory: string; marker: string };
  private closing?: Promise<void>;
  private checking?: Promise<void>;
  private nativeFinished = false;
  private closed = false;
  constructor(
    readonly executable: string,
    private readonly digest: string,
    private identity: LaunchStatIdentity,
    private readonly original: AbortSignal | undefined,
    proof: symbol,
    private readonly metadataOnly = false,
  ) {
    if (proof !== qualifiedConstruction) fail('source-unqualified');
  }

  get sourceDigest(): string {
    return this.digest;
  }

  bindAuthentication(authentication: { bindLaunch(launch: AgyQualifiedLaunch): void }): void {
    this.check();
    authentication.bindLaunch(this);
  }

  private check(signal?: AbortSignal, deadlineMs?: number, allowMetadataRehash = false) {
    if (this.closed) fail('closed');
    if (this.original?.aborted || this.lifetime.signal.aborted || signal?.aborted)
      throw cancelled();
    if (deadlineMs !== undefined && (!Number.isSafeInteger(deadlineMs) || deadlineMs <= Date.now()))
      fail('deadline-exceeded');
    let stat;
    try {
      stat = lstatSync(this.executable, { bigint: true });
    } catch {
      fail('source-changed');
    }
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      realpathSync.native(this.executable) !== this.executable ||
      stat.size !== this.identity.size
    )
      fail('source-changed');
    const metadataMatches =
      stat.dev === this.identity.dev &&
      stat.ino === this.identity.ino &&
      stat.mtimeNs === this.identity.mtimeNs &&
      stat.ctimeNs === this.identity.ctimeNs;
    if (!metadataMatches && !allowMetadataRehash) {
      if (stat.size <= SMALL_SOURCE_REHASH_THRESHOLD_BYTES) {
        if (
          createHash('sha256').update(readFileSync(this.executable)).digest('hex') !== this.digest
        )
          fail('source-changed');
        this.identity = {
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeNs: stat.mtimeNs,
          ctimeNs: stat.ctimeNs,
        };
      } else {
        fail('source-changed');
      }
    }
  }

  async assertCurrent(signal?: AbortSignal) {
    invalidateAgyRuntimeRelease();
    try {
      this.check(signal, undefined, true);
      this.checking ??= (async () => {
        const stat = await fs.lstat(this.executable, { bigint: true }).catch(() => undefined);
        if (
          !stat ||
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          (await fs.realpath(this.executable)) !== this.executable
        ) {
          fail('source-changed');
        }
        const metadataUnchanged =
          stat.dev === this.identity.dev &&
          stat.ino === this.identity.ino &&
          stat.size === this.identity.size &&
          stat.mtimeNs === this.identity.mtimeNs &&
          stat.ctimeNs === this.identity.ctimeNs;
        if (stat.size <= SMALL_SOURCE_REHASH_THRESHOLD_BYTES || !metadataUnchanged) {
          if (
            createHash('sha256')
              .update(await fs.readFile(this.executable))
              .digest('hex') !== this.digest
          ) {
            fail('source-changed');
          }
          this.identity = {
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeNs: stat.mtimeNs,
            ctimeNs: stat.ctimeNs,
          };
        }
      })().finally(() => {
        this.checking = undefined;
      });
      await this.checking;
      this.check(signal);
    } finally {
      invalidateAgyRuntimeRelease();
    }
  }

  configureNative(permit: NativePermit) {
    if (this.metadataOnly) fail('metadata-only');
    this.check(permit.signal);
    if (this.nativeFinished) fail('native-run-finished');
    this.native = permit;
  }

  async prepareRuntime(executable: string, home: string): Promise<AgyMcpRuntime> {
    if (this.metadataOnly) fail('metadata-only');
    const permit = this.native;
    if (!permit || this.nativeFinished) fail('native-proof-required');
    this.check(permit.signal);
    await permit.assertCurrent();
    const preparationDeadline = Date.now() + 120_000;
    const deadline = new AbortController(),
      timer = setTimeout(
        () => deadline.abort(new Error('cli-native-launch-deadline-exceeded')),
        120_000,
      );
    const signal = AbortSignal.any([
      permit.signal,
      this.lifetime.signal,
      deadline.signal,
      ...(this.original ? [this.original] : []),
    ]);
    let runtimeCreated = false;
    try {
      const canonical = await fs.realpath(executable),
        identity = await fs.stat(executable),
        canonicalHome = await fs.realpath(home);
      const assertSelected = async (extra?: AbortSignal) => {
        this.check(extra);
        const stat = await fs.stat(executable);
        if (
          !stat.isFile() ||
          (await fs.realpath(executable)) !== canonical ||
          stat.dev !== identity.dev ||
          stat.ino !== identity.ino ||
          stat.size !== identity.size ||
          stat.mtimeMs !== identity.mtimeMs ||
          stat.ctimeMs !== identity.ctimeMs
        )
          fail('runtime-source-changed');
        this.check(extra);
      };
      const runtime = await prepareAgyMcpRuntime(
        canonical,
        canonicalHome,
        signal,
        // Future retained-anchor checks must not capture the completed physical
        // task's signal. Initial copy passes it as extra; outer lifetime stays.
        (paths, extra) =>
          attestAgyRuntimeAttributes(
            paths,
            AbortSignal.any([
              this.lifetime.signal,
              ...(this.original ? [this.original] : []),
              ...(extra ? [extra] : []),
            ]),
            Date.now() + 30_000,
          ),
        async (directory, extra) => {
          if (directory !== path.join(canonicalHome, 'bridge', 'runtime')) fail('runtime-owner');
          const current = AbortSignal.any([signal, ...(extra ? [extra] : [])]);
          return initializeAgyRuntimeDirectory(
            canonicalHome,
            current,
            preparationDeadline,
            async () => {
              this.check(current);
              await assertSelected(current);
              await permit.assertCurrent();
              this.check(current);
            },
            () => {
              runtimeCreated = true;
            },
          );
        },
      );
      this.check(signal);
      await permit.assertCurrent();
      await assertSelected(signal);
      let inFlight: Promise<void> | undefined, invalid: unknown;
      return createAgyRuntimeReleaseAudit(
        runtime,
        this,
        executable,
        async (extra, auditRuntime) => {
          this.check(extra);
          await assertSelected(extra);
          this.check(extra);
          if (invalid) throw invalid;
          if (!inFlight) {
            const expiry = new AbortController(),
              timer = setTimeout(
                () => expiry.abort(new Error('cli-native-launch-deadline-exceeded')),
                30_000,
              );
            const shared = AbortSignal.any([
              this.lifetime.signal,
              expiry.signal,
              ...(this.original ? [this.original] : []),
            ]);
            const audit = Promise.resolve()
              .then(() => auditRuntime(shared))
              .catch((error) => {
                invalid = error;
                throw error;
              })
              .finally(() => {
                clearTimeout(timer);
                this.audits.delete(audit);
                if (inFlight === audit) inFlight = undefined;
              });
            inFlight = audit;
            this.audits.add(audit);
            void audit.catch(() => {});
          }
          const audit = inFlight;
          // Detach this caller only. The shared full audit belongs to the outer
          // source lease, never to the first physical query that happens to join.
          await new Promise<void>((resolve, reject) => {
            const cancel = () => {
              cleanup();
              reject(extra?.reason ?? cancelled());
            };
            const cleanup = () => extra?.removeEventListener('abort', cancel);
            extra?.addEventListener('abort', cancel, { once: true });
            if (extra?.aborted) cancel();
            audit.then(
              () => {
                cleanup();
                resolve();
              },
              (error) => {
                cleanup();
                reject(error);
              },
            );
          });
          this.check(extra);
          await assertSelected(extra);
          this.check(extra);
        },
      );
    } catch (error) {
      // An existing directory or interrupted, unproved native creation must
      // never be adopted or recursively removed by the profile owner.
      if (
        !runtimeCreated &&
        (await fs
          .lstat(path.join(home, 'bridge', 'runtime'))
          .catch((reason: NodeJS.ErrnoException) => {
            if (reason.code === 'ENOENT') return undefined;
            return true;
          }))
      )
        this.unprovedRuntimeHomes.add(key(await fs.realpath(home).catch(() => path.resolve(home))));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  assertProfileCleanup(home: string): void {
    if (this.unprovedRuntimeHomes.has(key(home))) fail('runtime-creation-cleanup-unproved');
  }

  /** Called only after the authentication lease verifies its exact owned copy. */
  async registerProfile(home: string, pipe?: PipeProof, runtime?: RuntimeProof, mcp?: McpProof) {
    if (this.metadataOnly) fail('metadata-only');
    const permit = this.native;
    if (!permit) fail('native-proof-required');
    this.check(permit.signal);
    await permit.assertCurrent();
    const canonical = await fs.realpath(home);
    this.check(permit.signal);
    if (profiles.has(key(canonical))) fail('profile-already-bound');
    if (runtime) await this.smokeRuntime(canonical, runtime, permit);
    if (pipe) {
      if (!runtime || !mcp || mcp.path !== path.join(canonical, 'bridge', 'mcpServer.mjs'))
        fail('mcp-preflight-required');
      await this.preflightMcp(canonical, runtime, mcp, permit);
    }
    this.check(permit.signal);
    profiles.set(key(canonical), {
      lease: this,
      permit,
      consumed: false,
      ...(pipe ? { pipe } : {}),
      ...(runtime ? { runtime } : {}),
    });
    this.homes.add(key(canonical));
  }

  private async smokeRuntime(
    home: string,
    runtime: RuntimeProof,
    permit: NativePermit,
  ): Promise<void> {
    if (runtime.directory !== path.join(home, 'bridge', 'runtime')) fail('runtime-owner');
    const child = this.start(
      [],
      home,
      { ...agyOwnedEnvironment(home), ELECTRON_RUN_AS_NODE: '1' },
      permit,
      undefined,
      runtime,
      true,
    );
    let stdout = '',
      stderr = '';
    child.onStdoutLine((line) => {
      stdout += `${line}\n`;
      if (stdout.length > 1024) child.kill();
    });
    child.onStderrData((text) => {
      stderr += text;
      if (stderr.length > 1024) child.kill();
    });
    const process = [...this.children].find((row) => row.child === child)!;
    let failure: unknown;
    try {
      await child.writeLine('CLOSURE_AGY_SMOKE');
      child.endStdin();
      const code = await new Promise<number | null>((resolve) => child.onExit(resolve));
      await process.closed;
      this.check(permit.signal);
      await permit.assertCurrent();
      await runtime.assertCurrent(permit.signal);
      if (
        code !== 0 ||
        stdout !== 'CLOSURE_AGY_NODE_SMOKE\n' ||
        stderr !== 'CLOSURE_AGY_NODE_STDERR\n'
      )
        fail('runtime-smoke-failed');
    } catch (error) {
      failure = error;
    } finally {
      child.kill();
      try {
        await process.closed;
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  /** Independent usability check; it never authenticates the real CLI's pipe. */
  private async preflightMcp(
    home: string,
    runtime: RuntimeProof,
    mcp: McpProof,
    permit: NativePermit,
  ): Promise<void> {
    const name =
      globalThis.process.platform === 'win32'
        ? `\\\\.\\pipe\\closure-agy-bridge-preflight-${randomUUID()}`
        : globalThis.process.platform === 'linux'
          ? buildLinuxBridgeSocketPath(`preflight-${randomUUID()}`)
          : `/tmp/cl-agyp-${randomBytes(6).toString('hex')}.sock`;
    const token = randomBytes(32).toString('hex');
    const sockets = new Set<Socket>();
    let greeted = false,
      failure: unknown,
      child: Child | undefined;
    const refuse = (error: unknown) => {
      failure ??= error;
      child?.kill();
    };
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', refuse);
      let text = '',
        received = false;
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        text += chunk;
        // The native ACL control handle sends zero protocol bytes. The only
        // data-bearing connection may send this exact independent hello.
        if (text.length > 256 || received) {
          refuse(new Error('cli-native-launch-mcp-preflight-protocol'));
          return;
        }
        const at = text.indexOf('\n');
        if (at < 0) return;
        try {
          const frame: unknown = JSON.parse(text.slice(0, at));
          if (
            greeted ||
            text.slice(at + 1) ||
            !frame ||
            typeof frame !== 'object' ||
            Array.isArray(frame) ||
            Object.keys(frame).sort().join(',') !== 'op,token' ||
            (frame as { op?: unknown }).op !== 'hello' ||
            (frame as { token?: unknown }).token !== token
          )
            fail('mcp-preflight-protocol');
          received = true;
          greeted = true;
          text = '';
          socket.write('{"op":"welcome","ok":true}\n');
        } catch (error) {
          refuse(error);
        }
      });
    });
    let process: { child: Child; closed: Promise<void> } | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(name, () => {
          if (globalThis.process.platform === 'linux') {
            secureLinuxUdsSocketFile(name);
          } else if (globalThis.process.platform !== 'win32' && name.endsWith('.sock')) {
            try {
              chmodSync(name, 0o600);
            } catch {
              /* best-effort */
            }
          }
          resolve();
        });
      });
      await mcp.assertCurrent();
      this.check(permit.signal);
      const pipe = {
        name,
        assertCurrent: async () => {
          this.check(permit.signal);
          await mcp.assertCurrent();
          if (!server.listening || failure)
            throw failure ?? new Error('cli-native-launch-mcp-preflight-owner');
        },
      };
      child = this.start(
        [],
        home,
        {
          ...agyOwnedEnvironment(home),
          ELECTRON_RUN_AS_NODE: '1',
          CLOSURE_BRIDGE_NATIVE_ONLY: '1',
          CLOSURE_BRIDGE_PIPE: name,
          CLOSURE_BRIDGE_TOKEN: token,
        },
        permit,
        pipe,
        runtime,
        false,
        true,
      );
      process = [...this.children].find((row) => row.child === child)!;
      let state = 0,
        stderrBytes = 0;
      let resolveProtocol!: () => void, rejectProtocol!: (error: unknown) => void;
      const protocol = new Promise<void>((resolve, reject) => {
        resolveProtocol = resolve;
        rejectProtocol = reject;
      });
      void protocol.catch(() => {});
      child.onStderrData((text) => {
        if ((stderrBytes += Buffer.byteLength(text)) > 4096 || text.includes('\u001b]'))
          refuse(new Error('cli-native-launch-mcp-preflight-output'));
      });
      child.onStdoutLine((line) => {
        try {
          if (line.length > 4096 || failure)
            throw failure ?? new Error('cli-native-launch-mcp-preflight-output');
          const frame: unknown = JSON.parse(line);
          if (!frame || typeof frame !== 'object' || Array.isArray(frame))
            fail('mcp-preflight-response');
          const value = frame as {
            jsonrpc?: unknown;
            id?: unknown;
            result?: { protocolVersion?: unknown; tools?: unknown };
          };
          if (value.jsonrpc !== '2.0' || !value.result || !greeted) fail('mcp-preflight-response');
          if (state === 0 && value.id === 1 && value.result.protocolVersion === '2025-11-25') {
            state = 1;
            void child!
              .writeLine('{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')
              .catch((error) => {
                refuse(error);
                rejectProtocol(error);
              });
          } else if (
            state === 1 &&
            value.id === 2 &&
            Array.isArray(value.result.tools) &&
            value.result.tools.length === 0
          ) {
            state = 2;
            child!.endStdin();
            resolveProtocol();
          } else fail('mcp-preflight-response');
        } catch (error) {
          refuse(error);
          rejectProtocol(error);
        }
      });
      child.onExit((code) => {
        if (state !== 2 || code !== 0)
          rejectProtocol(failure ?? new Error('cli-native-launch-mcp-preflight-exit'));
      });
      await child.writeLine(
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{}}}',
      );
      await protocol;
      await process.closed;
      if (failure) throw failure;
      this.check(permit.signal);
      await permit.assertCurrent();
      await mcp.assertCurrent();
      await runtime.assertCurrent(permit.signal);
    } catch (error) {
      failure ??= error;
    } finally {
      child?.kill();
      try {
        await process?.closed;
      } catch (error) {
        failure ??= error;
      }
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      if (globalThis.process.platform === 'linux') {
        cleanupLinuxUdsSocketFile(name);
      } else if (globalThis.process.platform !== 'win32' && name.endsWith('.sock')) {
        try {
          unlinkSync(name);
        } catch {
          /* best-effort */
        }
      }
    }
    if (failure) throw failure;
  }

  async metadataCommand(
    command: '--version' | '--help' | 'models',
    signal: AbortSignal,
    deadlineMs: number,
    authenticated?: { home: string; assertCurrent(): Promise<void> },
    options?: { forceEmptyModelProvider?: boolean },
  ): Promise<string> {
    if (
      !['--version', '--help', 'models'].includes(command) ||
      (command === 'models' && !authenticated)
    )
      fail('metadata-proof-required');
    if (options?.forceEmptyModelProvider && command !== 'models') fail('metadata-only');
    this.check(signal, deadlineMs, true);
    await this.assertCurrent(signal);
    this.check(signal, deadlineMs);
    let home: string;
    if (authenticated) {
      await authenticated.assertCurrent();
      home = await fs.realpath(authenticated.home);
    } else {
      if (!this.metadata) {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-metadata-')),
          marker = randomUUID();
        await fs.mkdir(path.join(directory, 'temp'));
        await fs.writeFile(
          path.join(directory, 'marker.json'),
          JSON.stringify({ pid: process.pid, marker }),
          { flag: 'wx', mode: 0o600 },
        );
        this.metadata = { directory: await fs.realpath(directory), marker };
      }
      home = this.metadata.directory;
    }
    const proxyEnv = command === 'models' ? await resolveAntigravityProxyEnvironment() : {};
    this.check(signal, deadlineMs);
    if (authenticated) await authenticated.assertCurrent();
    const permit = {
      signal,
      deadlineMs,
      assertCurrent: async () => {
        await this.assertCurrent(signal);
        await authenticated?.assertCurrent();
      },
    };
    const args =
      command === 'models' && options?.forceEmptyModelProvider === true
        ? [...AGY_METADATA_EMPTY_MODEL_PROVIDER_ARGS]
        : [command];
    const child = this.start(args, home, { ...agyOwnedEnvironment(home), ...proxyEnv }, permit);
    let stdout = '',
      stderr = '';
    child.onStdoutLine((line) => {
      stdout += `${line}\n`;
      if (stdout.length > 1024 * 1024) child.kill();
    });
    child.onStderrData((chunk) => {
      stderr += chunk;
      if (stderr.length > 1024 * 1024) child.kill();
    });
    const code = await new Promise<number | null>((resolve) => child.onExit(resolve));
    this.check(signal, deadlineMs);
    await authenticated?.assertCurrent();
    if (code !== 0 || stdout.length > 1024 * 1024 || stderr.length > 1024 * 1024)
      fail('metadata-failed');
    return command === '--help' ? stdout + stderr : stdout;
  }

  spawnNative(
    args: string[],
    cwd: string,
    env: Record<string, string>,
    permit: NativePermit,
    pipe?: PipeProof,
    runtime?: RuntimeProof,
  ): Child {
    if (this.metadataOnly) fail('metadata-only');
    this.check(permit.signal);
    const home = env.HOME;
    if (
      !home ||
      env.USERPROFILE !== home ||
      env.JETSKI_SERVICE_ENDPOINT_URL !== permit.endpoint ||
      env.CLOUD_CODE_URL !== permit.endpoint
    )
      fail('environment-proof-mismatch');
    if (
      !permit.modelId ||
      args.filter((value) => value === '--model').length !== 1 ||
      args[args.indexOf('--model') + 1] !== permit.modelId
    )
      fail('model-proof-mismatch');
    return this.start(
      args,
      cwd,
      {
        ...agyOwnedEnvironment(home),
        ...(permit.endpoint
          ? { CLOUD_CODE_URL: permit.endpoint, JETSKI_SERVICE_ENDPOINT_URL: permit.endpoint }
          : {}),
      },
      permit,
      pipe,
      runtime,
      false,
      false,
      true,
    );
  }

  private start(
    args: string[],
    cwd: string,
    env: Record<string, string>,
    permit: NativePermit,
    pipe?: PipeProof,
    runtime?: RuntimeProof,
    runtimeSmoke = false,
    mcpPreflight = false,
    generation = false,
  ): Child {
    const deadlineMs = runtimeSmoke || mcpPreflight ? Date.now() + 30_000 : permit.deadlineMs;
    this.check(permit.signal, generation ? undefined : deadlineMs);
    if (
      this.metadataOnly &&
      (!isAllowedMetadataArgs(args) ||
        pipe ||
        runtime ||
        runtimeSmoke ||
        mcpPreflight ||
        generation ||
        permit.modelId ||
        permit.endpoint)
    )
      fail('metadata-only');
    const home = env.HOME;
    const canonicalCwd = realpathSync.native(cwd);
    if (canonicalCwd !== home && !workingDirectories.has(key(canonicalCwd)))
      fail('working-directory-proof-required');
    const signal = AbortSignal.any([
      permit.signal,
      this.lifetime.signal,
      ...(this.original ? [this.original] : []),
    ]);
    const input: AgyRestrictedPermit = {
      executable: runtimeSmoke || mcpPreflight ? runtime!.executable : this.executable,
      sourceDigest: runtimeSmoke || mcpPreflight ? runtime!.executableDigest : this.digest,
      args,
      cwd: canonicalCwd,
      home,
      environment: env,
      signal,
      deadlineMs,
      ...(generation ? { generation: true } : {}),
      ...(pipe ? { pipe } : {}),
      ...(runtime ? { runtime } : {}),
      ...(runtimeSmoke ? { runtimeSmoke: true } : {}),
      ...(mcpPreflight ? { mcpPreflight: true } : {}),
      ...(!runtimeSmoke && !mcpPreflight ? { reuseRestrictedBinaryCache: true } : {}),
      assertCurrent: async () => {
        this.check(signal, generation ? undefined : deadlineMs, true);
        await Promise.all([this.assertCurrent(signal), permit.assertCurrent()]);
        if (
          canonicalCwd !== home &&
          (await fs.readFile(path.join(canonicalCwd, 'marker.json'), 'utf8')) !==
            workingDirectories.get(key(canonicalCwd))
        )
          fail('working-directory-owner-changed');
        this.check(signal, generation ? undefined : deadlineMs);
      },
    };
    const retire = bindAgyNativeRuntimeRelease(
      input,
      permit,
      this,
      () => {
        this.check(signal, generation ? undefined : deadlineMs);
      },
      canonicalCwd !== home,
    );
    let process: ReturnType<typeof startAgyRestrictedProcess>;
    try {
      process = startAgyRestrictedProcess(input);
    } catch (error) {
      retire();
      throw error;
    }
    void process.closed.then(retire, retire);
    this.children.add(process);
    return process.child;
  }

  /** End this single-use physical run while retaining its prepared source
   * guard until explicit outer close. No old profile/pipe can spawn again. */
  async finishProcesses(): Promise<void> {
    retireAgyNativeReleasePermit(this.native);
    this.nativeFinished = true;
    this.native = undefined;
    for (const home of this.homes) profiles.delete(home);
    for (const row of this.children) if (!row.child.hasExited()) row.child.kill();
    const results = await Promise.allSettled(
      [...this.children].map((row) => row.closed).concat([...this.audits]),
    );
    const failure = results.find((row) => row.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }

  close(deadlineMs = Date.now() + 5000): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.lifetime.abort();
    retireAgyNativeReleasePermit(this.native);
    retireAgyRuntimeReleaseAudits(this);
    for (const home of this.homes) profiles.delete(home);
    this.closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const results = await Promise.race([
        Promise.allSettled([...this.children].map((row) => row.closed).concat([...this.audits])),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('cli-native-launch-close-timeout')),
            Math.max(1, deadlineMs - Date.now()),
          );
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      const failure = results.find((row) => row.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
      if (this.metadata) {
        const { directory, marker } = this.metadata;
        if ((await fs.realpath(directory)) !== directory) fail('metadata-owner-changed');
        const owner = JSON.parse(
          await fs.readFile(path.join(directory, 'marker.json'), 'utf8'),
        ) as { pid: number; marker: string };
        if (owner.pid !== process.pid || owner.marker !== marker) fail('metadata-owner-changed');
        await fs.rm(directory, { recursive: true, force: true });
      }
    })();
    return this.closing;
  }
}

/** Installed pool gate: consent/legacy bridge alone cannot create a process. */
export const spawnQualifiedAgy: SpawnCli = (executable, args, options) => {
  const home = options.env?.HOME,
    binding = home ? profiles.get(key(realpathSync.native(home))) : undefined;
  if (
    !binding ||
    binding.consumed ||
    options.replaceEnv !== true ||
    executable !== binding.lease.executable
  )
    fail('native-proof-required');
  binding.consumed = true;
  return binding.lease.spawnNative(
    args,
    options.cwd,
    options.env!,
    binding.permit,
    binding.pipe,
    binding.runtime,
  );
};
