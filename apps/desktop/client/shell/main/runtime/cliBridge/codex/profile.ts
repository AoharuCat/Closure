import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, realpath } from 'node:fs/promises';
import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  CodexCliError,
  record,
  string,
  type CodexRpcConnection,
} from '@closure/model-protocols/codex-cli';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { mergeLinuxPathWithUserBins } from '@closure/shell-core/platform/adapter/linux/shellEnv';
import { getCachedDarwinHydratedPath as getHydratedPosixPath } from '@closure/shell-core/platform/adapter/darwin/shellPath';
import { probeDarwinExternalCliCredentials } from '@closure/shell-core/platform/adapter/darwin/keychainAndPath';
import { resolveDarwinSystemProxy as resolveMacosSystemProxy } from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import { buildCliProxyEnvOverlay as buildCliProxyEnv } from '@closure/shell-core/platform/adapter/sharedProxy';
import type {
  ExternalCliCredentialProbe as CodexKeychainProbeResult,
  ResolvedSystemProxyInfo,
} from '@closure/shell-core/platform/adapter/types';

const probeCodexKeychainCredentials = () =>
  process.platform === 'darwin'
    ? probeDarwinExternalCliCredentials('codex')
    : Promise.resolve<CodexKeychainProbeResult>({
        tool: 'codex',
        found: false,
        reason: 'unsupported-platform',
      });
import {
  CodexStdioConnection,
  codexVersion,
  qualifyCodexPublicProtocol,
  type CodexCommand,
} from './process';
import {
  CodexAuthenticationLifecycle,
  CodexAuthenticationStateError,
  authenticationSuffix,
  assertCodexAuthenticationActive,
  createCodexAuthenticationRoot,
  secureCodexAuthenticationRoot,
} from './authentication';
import { readManagedDocument } from './managedAuthDocument';
import type { CodexManagedAuthLease, CodexManagedAuthService } from './managedAuth';
import {
  isCodexDedicatedReference,
  type CodexDedicatedAuthResolver,
  type CodexDedicatedAuthSnapshot,
} from './dedicatedSource';

const disabledFeatures = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'remote_plugin',
  'browser_use',
  'computer_use',
  'image_generation',
  'multi_agent',
  'multi_agent_v2',
  'hooks',
  'view_image',
  'js_repl',
  'code_mode',
  'tool_search',
  'tool_suggest',
  'memories',
  'sleep_tool',
  'skill_search',
  'request_permissions_tool',
  'unified_exec_tty',
  'shell_snapshot',
  'unbounded_connection_retries',
  'respect_system_proxy',
  'system_proxy_fallback',
];
export const CODEX_ISOLATION_OVERRIDES = [
  'analytics.enabled=false',
  'feedback.enabled=false',
  'web_search="disabled"',
  'project_doc_max_bytes=0',
  'agents.enabled=false',
  'include_environment_context=false',
  'include_apps_instructions=false',
  'include_collaboration_mode_instructions=false',
  'allow_login_shell=false',
  'shell_environment_policy.inherit="none"',
  'cli_auth_credentials_store="file"',
  'mcp_oauth_credentials_store="file"',
  'sandbox_mode="read-only"',
  'approval_policy="never"',
  'project_root_markers=[".closure-cli-root"]',
  'features.code_mode_host=true',
  ...disabledFeatures.map((name) => `features.${name}=false`),
] as const;
export interface CodexOwnedProfile {
  readonly root: string;
  readonly home: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly authenticationFingerprint?: string;
  readonly authentication?: CodexAuthenticationLifecycle;
  readonly managedAuthentication?: CodexManagedAuthLease;
  assertAuthenticationCurrent?(signal?: AbortSignal): Promise<void>;
  cleanup(): Promise<void>;
}
/** Main-only source injection; never selected by renderer/model/config payloads. */
export interface CodexProfileSources {
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly homeDir?: string;
  /** Anonymous protocol fixtures must opt out rather than inspect user auth. */
  readonly defaultAuthentication?: boolean;
  readonly managedAuth?: CodexManagedAuthService | (() => CodexManagedAuthService);
  readonly dedicatedAuth?: CodexDedicatedAuthResolver | (() => CodexDedicatedAuthResolver);
  /** Empty, fresh official login home; never imports default credentials. */
  readonly protectedAuthentication?: boolean;
  /** Optional injectable macOS Keychain probe (defaults to `probeCodexKeychainCredentials` on `darwin`). */
  readonly probeKeychain?: () => Promise<CodexKeychainProbeResult>;
  /** Optional injectable system proxy resolver (defaults to Electron/`scutil` OS proxy on `darwin`). */
  readonly resolveProxy?: (targetUrl: string) => Promise<ResolvedSystemProxyInfo | undefined>;
}
const CODEX_KEYCHAIN_AUTH_REF = 'keychain:codex-auth';
function defaultCodexAuthenticationPath(sources: CodexProfileSources): string {
  const codexHome =
    (sources.env ?? process.env).CODEX_HOME?.trim() ||
    path.join(sources.homeDir ?? os.homedir(), '.codex');
  if (!path.isAbsolute(codexHome)) throw new CodexCliError('codex-default-auth-home-invalid');
  return path.join(codexHome, 'auth.json');
}
export async function resolveCodexAuthenticationReference(
  configRef?: string,
  signal?: AbortSignal,
  sources: CodexProfileSources = {},
): Promise<string | undefined> {
  assertCodexAuthenticationActive(signal, 'profile-root');
  const explicit = configRef?.trim();
  if (explicit) {
    if (isCodexDedicatedReference(explicit)) return explicit;
    if (!path.isAbsolute(explicit)) throw new CodexCliError('codex-auth-reference-invalid');
    return explicit;
  }
  if (sources.defaultAuthentication === false) return undefined;
  const source = defaultCodexAuthenticationPath(sources);
  let selected;
  try {
    selected = await lstat(source);
  } catch {
    assertCodexAuthenticationActive(signal, 'profile-root');
    if (process.platform === 'darwin' || sources.probeKeychain) {
      const keychain = await (sources.probeKeychain ?? probeCodexKeychainCredentials)();
      assertCodexAuthenticationActive(signal, 'profile-root');
      if (keychain.found && keychain.rawJson) {
        if (keychain.hasTokens && !keychain.hasApiKey) {
          throw new CodexCliError('codex-dedicated-login-required');
        }
        return CODEX_KEYCHAIN_AUTH_REF;
      }
    }
    // File storage only: absence is not proof of the user's keyring/login state.
    throw new CodexCliError('codex-default-auth-file-unavailable');
  }
  assertCodexAuthenticationActive(signal, 'profile-root');
  if (selected.isSymbolicLink() || !selected.isFile() || selected.size > 256 * 1024)
    throw new CodexCliError('codex-auth-reference-invalid');
  return source;
}
export async function createCodexProfile(
  command: CodexCommand,
  configRef?: string,
  signal?: AbortSignal,
  sources: CodexProfileSources = {},
): Promise<CodexOwnedProfile> {
  assertCodexAuthenticationActive(signal, 'profile-root');
  const authRef = await resolveCodexAuthenticationReference(configRef, signal, sources);
  const created =
    authRef || sources.protectedAuthentication
      ? await createCodexAuthenticationRoot(os.tmpdir(), signal)
      : await mkdtemp(path.join(os.tmpdir(), 'closure-codex-'));
  // Resolve canonical path across Windows 8.3 short aliases and macOS `/var -> /private/var` tmpdir symlinks.
  const root = process.platform === 'win32' ? realpathSync.native(created) : realpathSync(created);
  const home = path.join(root, 'profile'),
    cwd = path.join(root, 'work');
  const loginOwner =
    sources.protectedAuthentication && !authRef
      ? {
          stat: await lstat(root, { bigint: true }),
          marker: await readFile(path.join(root, '.closure-auth-root-owner')),
        }
      : undefined;
  let authentication: CodexAuthenticationLifecycle | undefined;
  let managedAuthentication: CodexManagedAuthLease | undefined;
  try {
    if (authRef || sources.protectedAuthentication)
      await secureCodexAuthenticationRoot(root, 'profile-root', signal);
    for (const dir of [home, cwd, path.join(root, 'user'), path.join(root, 'temp')]) {
      assertWithinProject(root, dir);
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    const marker = path.join(cwd, '.closure-cli-root');
    assertWithinProject(root, marker);
    await writeFile(marker, 'Closure owned CLI workspace', { flag: 'wx', mode: 0o600 });
    assertCodexAuthenticationActive(signal, 'profile-root');
    const selectedAuth = authRef
      ? await copySelectedAuth(authRef, home, signal, sources)
      : undefined;
    if (selectedAuth) {
      managedAuthentication = selectedAuth.managed;
      authentication = CodexAuthenticationLifecycle.create(
        root,
        home,
        selectedAuth.source,
        selectedAuth.sourceRealPath,
        selectedAuth.sourceBytes,
        selectedAuth.ownedBytes,
        managedAuthentication,
      );
      await authentication.initialize(signal);
    }
    const env: NodeJS.ProcessEnv = {};
    for (const key of [
      'SystemRoot',
      'WINDIR',
      'SystemDrive',
      'COMSPEC',
      'PATHEXT',
      'LANG',
      'LC_ALL',
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const systemPathEntries =
      process.platform === 'win32'
        ? [path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32')]
        : process.platform === 'darwin'
          ? getHydratedPosixPath(sources.env ?? process.env)
              .split(path.delimiter)
              .filter(Boolean)
          : process.platform === 'linux'
            ? ['/usr/local/bin', '/usr/bin', '/bin']
            : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
    const linuxExtraPathEntries: string[] = [];
    if (process.platform === 'linux') {
      if (command.extraPathDirs) linuxExtraPathEntries.push(...command.extraPathDirs);
      if (command.executable && command.executable !== command.command) {
        linuxExtraPathEntries.push(path.dirname(command.executable));
      }
      const hasNodeInDirs = (dirs: readonly string[]) =>
        dirs.some((dir) => {
          try {
            const candidate = realpathSync(path.join(dir, 'node'));
            if (!statSync(candidate).isFile()) return false;
            accessSync(candidate, fsConstants.X_OK);
            return true;
          } catch {
            return false;
          }
        });
      const initialLinuxDirs = [
        path.dirname(command.command),
        ...linuxExtraPathEntries,
        ...systemPathEntries,
      ];
      if (!hasNodeInDirs(initialLinuxDirs)) {
        const mergedDirs = mergeLinuxPathWithUserBins(
          (sources.env ?? process.env).PATH,
          sources.homeDir,
        )
          .split(path.delimiter)
          .filter(Boolean);
        const nodeDir = mergedDirs.find((dir) => hasNodeInDirs([dir]));
        if (nodeDir) linuxExtraPathEntries.push(nodeDir);
      }
    }
    const proxyInfo = sources.resolveProxy
      ? await sources.resolveProxy('https://api.openai.com').catch(() => undefined)
      : process.platform === 'darwin' && !process.env.VITEST
        ? await resolveMacosSystemProxy('https://api.openai.com', { skipEnv: true }).catch(
            () => undefined,
          )
        : undefined;
    Object.assign(
      env,
      {
        CODEX_HOME: home,
        USERPROFILE: path.join(root, 'user'),
        HOME: path.join(root, 'user'),
        APPDATA: path.join(root, 'user', 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(root, 'user', 'AppData', 'Local'),
        TEMP: path.join(root, 'temp'),
        TMP: path.join(root, 'temp'),
        TMPDIR: path.join(root, 'temp'),
        ELECTRON_RUN_AS_NODE: '1',
        PATH: [
          ...new Set(
            [path.dirname(command.command), ...linuxExtraPathEntries, ...systemPathEntries].filter(
              Boolean,
            ),
          ),
        ].join(path.delimiter),
      },
      buildCliProxyEnv(env, proxyInfo),
    );
    if (managedAuthentication)
      env.CODEX_REFRESH_TOKEN_URL_OVERRIDE = managedAuthentication.endpoint;
    return {
      root,
      home,
      cwd,
      env,
      ...(selectedAuth === undefined
        ? {}
        : { authenticationFingerprint: selectedAuth.fingerprint, authentication }),
      ...(managedAuthentication ? { managedAuthentication } : {}),
      assertAuthenticationCurrent: async (currentSignal) => {
        assertCodexAuthenticationActive(currentSignal, 'profile-root');
        if (!configRef?.trim() && authRef && authRef !== CODEX_KEYCHAIN_AUTH_REF) {
          let current: string;
          try {
            current = defaultCodexAuthenticationPath(sources);
          } catch {
            authentication!.invalidateSourceSelection();
          }
          const normalize = (value: string) => foldPathForDenyOrKey(path.resolve(value));
          if (normalize(current!) !== normalize(authRef))
            authentication!.invalidateSourceSelection();
        }
        await authentication?.check(currentSignal);
        await selectedAuth?.dedicated?.assertCurrent(currentSignal);
        assertCodexAuthenticationActive(currentSignal, 'profile-root');
      },
      cleanup: async () => {
        try {
          await authentication?.finish();
        } finally {
          await managedAuthentication?.close();
        }
        if (loginOwner) {
          const current = await lstat(root, { bigint: true });
          if (
            !current.isDirectory() ||
            current.isSymbolicLink() ||
            current.dev !== loginOwner.stat.dev ||
            current.ino !== loginOwner.stat.ino ||
            (await realpath(root)) !== root ||
            !(await readFile(path.join(root, '.closure-auth-root-owner'))).equals(loginOwner.marker)
          )
            throw new CodexCliError('codex-authentication-ownership-unverified');
          await secureCodexAuthenticationRoot(root, 'auth-retention');
        }
        assertWithinProject(root, home);
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
        if (authentication?.signal.aborted)
          throw new CodexAuthenticationStateError(authentication.diagnostic());
      },
    };
  } catch (error) {
    authentication?.stop();
    const primary =
      error instanceof CodexCliError ? error : new CodexCliError('codex-profile-prepare-failed');
    if (authentication) {
      try {
        await authentication.finish();
      } catch (stateError) {
        if (stateError instanceof CodexAuthenticationStateError) {
          Object.assign(primary, { authenticationDiagnostic: stateError.authenticationDiagnostic });
          primary.message += authenticationSuffix(stateError.authenticationDiagnostic);
        }
        // An uncertain or changed copy is never removed by initialization cleanup.
        throw primary;
      } finally {
        await managedAuthentication?.close();
      }
    } else await managedAuthentication?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    throw primary;
  }
}
function validateCodexAuthPayload(parsed: Record<string, unknown>): void {
  const permitted = new Set(['auth_mode', 'OPENAI_API_KEY', 'tokens', 'last_refresh']);
  if (Object.keys(parsed).some((key) => !permitted.has(key)))
    throw new CodexCliError('codex-auth-reference-fields-unsupported');
  if (
    parsed.auth_mode != null &&
    !['chatgpt', 'apikey', 'apiKey'].includes(String(parsed.auth_mode))
  )
    throw new CodexCliError('codex-auth-reference-mode-unsupported');
  if (parsed.OPENAI_API_KEY != null && typeof parsed.OPENAI_API_KEY !== 'string')
    throw new CodexCliError('codex-auth-reference-invalid');
  if (parsed.tokens != null) {
    const tokens = record(parsed.tokens, 'codex-auth-reference-invalid');
    const fields = new Set(['id_token', 'access_token', 'refresh_token', 'account_id']);
    if (
      Object.keys(tokens).some((key) => !fields.has(key)) ||
      Object.values(tokens).some((value) => value !== null && typeof value !== 'string')
    )
      throw new CodexCliError('codex-auth-reference-fields-unsupported');
  }
  if (parsed.last_refresh != null && typeof parsed.last_refresh !== 'string')
    throw new CodexCliError('codex-auth-reference-invalid');
}

async function copySelectedAuth(
  configRef: string,
  home: string,
  signal?: AbortSignal,
  sources: CodexProfileSources = {},
): Promise<{
  fingerprint: string;
  source: string;
  sourceRealPath: string;
  sourceBytes: Buffer;
  ownedBytes: Buffer;
  managed?: CodexManagedAuthLease;
  dedicated?: CodexDedicatedAuthSnapshot;
}> {
  assertCodexAuthenticationActive(signal, 'profile-root');
  if (isCodexDedicatedReference(configRef)) {
    if (!sources.dedicatedAuth || !sources.managedAuth)
      throw new CodexCliError('codex-dedicated-storage-unavailable');
    const resolver =
      typeof sources.dedicatedAuth === 'function' ? sources.dedicatedAuth() : sources.dedicatedAuth;
    const dedicated = await resolver.resolveDedicatedAuth(configRef, signal);
    await dedicated.assertCurrent(signal);
    const manager =
      typeof sources.managedAuth === 'function' ? sources.managedAuth() : sources.managedAuth;
    const managed = await manager.acquire(dedicated, signal);
    if (!managed) throw new CodexCliError('codex-dedicated-credential-invalid');
    const ownedBytes = managed.seed;
    try {
      await dedicated.assertCurrent(signal);
      await writeFile(path.join(home, 'auth.json'), ownedBytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      await managed.close();
      throw error;
    }
    return {
      ...dedicated,
      ownedBytes,
      managed,
      dedicated,
      fingerprint: createHash('sha256').update(ownedBytes).digest('hex'),
    };
  }
  if (configRef === CODEX_KEYCHAIN_AUTH_REF) {
    const keychain = await (sources.probeKeychain ?? probeCodexKeychainCredentials)();
    assertCodexAuthenticationActive(signal, 'profile-root');
    if (!keychain.found || !keychain.rawJson)
      throw new CodexCliError('codex-default-auth-file-unavailable');
    let parsed: Record<string, unknown>;
    try {
      parsed = record(JSON.parse(keychain.rawJson));
    } catch {
      throw new CodexCliError('codex-auth-reference-invalid');
    }
    validateCodexAuthPayload(parsed);
    const ownedBytes = Buffer.from(JSON.stringify(parsed));
    if (readManagedDocument(ownedBytes)) throw new CodexCliError('codex-dedicated-login-required');
    const target = path.join(home, 'auth.json');
    assertWithinProject(home, target);
    await writeFile(target, ownedBytes, { flag: 'wx', mode: 0o600 });
    const targetRealPath = await realpath(target);
    return {
      fingerprint: createHash('sha256').update(ownedBytes).digest('hex'),
      source: target,
      sourceRealPath: targetRealPath,
      sourceBytes: ownedBytes,
      ownedBytes,
    };
  }
  // Only an explicit pin or the documented single managed file reaches this copy.
  if (!path.isAbsolute(configRef)) throw new CodexCliError('codex-auth-reference-invalid');
  const selected = await lstat(configRef);
  const source = selected.isDirectory() ? path.join(configRef, 'auth.json') : configRef;
  const stat = await lstat(source);
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    path.basename(source).toLowerCase() !== 'auth.json' ||
    stat.size > 256 * 1024
  )
    throw new CodexCliError('codex-auth-reference-invalid');
  if (selected.isDirectory())
    assertWithinProject(await realpath(configRef), await realpath(source));
  const sourceRealPath = await realpath(source);
  let parsed: Record<string, unknown>;
  let sourceBytes: Buffer;
  assertCodexAuthenticationActive(signal, 'profile-root');
  try {
    sourceBytes = await readFile(source);
    parsed = record(JSON.parse(sourceBytes.toString('utf8')));
  } catch {
    throw new CodexCliError('codex-auth-reference-invalid');
  }
  validateCodexAuthPayload(parsed);
  const target = path.join(home, 'auth.json');
  assertWithinProject(home, target);
  const ownedBytes: Buffer = Buffer.from(JSON.stringify(parsed));
  // Lazy main service is never resolved for API-key or anonymous profiles.
  if (readManagedDocument(ownedBytes)) throw new CodexCliError('codex-dedicated-login-required');
  assertCodexAuthenticationActive(signal, 'profile-root');
  await writeFile(target, ownedBytes, { flag: 'wx', mode: 0o600 });
  return {
    fingerprint: createHash('sha256').update(ownedBytes).digest('hex'),
    source,
    sourceRealPath,
    sourceBytes,
    ownedBytes,
  };
}

export async function initializeCodex(
  rpc: CodexRpcConnection,
  profile: CodexOwnedProfile,
  signal?: AbortSignal,
  expectedVersion?: string,
): Promise<void> {
  const result = record(
    await rpc.request(
      'initialize',
      {
        clientInfo: { name: 'closure_cli_bridge', version: '1' },
        capabilities: { experimentalApi: true },
      },
      signal,
    ),
  );
  const version = /(?:^|[/ ])([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*)(?:[ (]|$)/.exec(
    string(result.userAgent),
  )?.[1];
  if (!version || (expectedVersion !== undefined && version !== expectedVersion))
    throw new CodexCliError('codex-handshake-version-mismatch');
  const normalize = (value: string) =>
    foldPathForDenyOrKey(
      process.platform === 'win32' ? realpathSync.native(value) : realpathSync(value),
    );
  if (normalize(string(result.codexHome)) !== normalize(profile.home))
    throw new CodexCliError('codex-handshake-home-mismatch');
  await rpc.notify('initialized');
}
export function codexSkillPaths(result: unknown, requireDisabled: boolean): string[] {
  const response = record(result);
  if (!Array.isArray(response.data)) throw new CodexCliError('codex-skills-preflight-invalid');
  const paths = new Set<string>();
  for (const group of response.data) {
    const entries = record(group).skills;
    if (!Array.isArray(entries)) throw new CodexCliError('codex-skills-preflight-invalid');
    for (const raw of entries) {
      const entry = record(raw);
      if (requireDisabled && entry.enabled !== false)
        throw new CodexCliError('codex-skills-not-isolated');
      paths.add(string(entry.path));
    }
  }
  return [...paths];
}
export async function qualifyCodexProfile(
  rpc: CodexRpcConnection,
  profile: CodexOwnedProfile,
  signal?: AbortSignal,
): Promise<void> {
  const result = record(await rpc.request('config/read', { includeLayers: true }, signal));
  if (!Array.isArray(result.layers)) throw new CodexCliError('codex-config-layers-unverified');
  for (const raw of result.layers) {
    const layer = record(raw),
      name = record(layer.name);
    if (name.type === 'sessionFlags') continue;
    if (name.type === 'user') {
      assertWithinProject(profile.home, string(name.file));
    } else if (name.type !== 'system') throw new CodexCliError('codex-managed-config-unqualified');
    if (Object.keys(record(layer.config)).length)
      throw new CodexCliError('codex-external-config-not-empty');
  }
  const config = record(result.config);
  if (
    config.sandbox_mode !== 'read-only' ||
    config.approval_policy !== 'never' ||
    config.web_search !== 'disabled'
  )
    throw new CodexCliError('codex-effective-config-mismatch');
  if (record(config.agents ?? {}).enabled !== false)
    throw new CodexCliError('codex-effective-agents-not-disabled');
  if (
    Object.keys(record(config.mcp_servers ?? {})).length ||
    Object.keys(record(config.plugins ?? {})).length ||
    Object.keys(record(config.hooks ?? {})).length
  )
    throw new CodexCliError('codex-private-capabilities-not-isolated');
  codexSkillPaths(await rpc.request('skills/list', {}, signal), true);
  const features = record(await rpc.request('experimentalFeature/list', {}, signal));
  if (!Array.isArray(features.data) || features.nextCursor != null)
    throw new CodexCliError('codex-features-preflight-invalid');
  const states = new Map(
    features.data.map((raw) => {
      const entry = record(raw);
      return [string(entry.name), entry.enabled];
    }),
  );
  if (states.get('code_mode_host') !== true) throw new CodexCliError('codex-code-host-unavailable');
  if (states.get('shell_tool') !== false)
    throw new CodexCliError('codex-shell-isolation-contract-missing');
  // unified_exec ignores the configured false on this build; shell_tool=false is
  // observed necessary to remove its model-visible declaration. This exception is
  // guarded separately from the read-only/never thread policy; it does not
  // qualify arbitrary native tool effects or authorize provider-native agents.
  for (const feature of disabledFeatures) {
    if (feature === 'unified_exec' || !states.has(feature)) continue;
    if (states.get(feature) !== false) throw new CodexCliError('codex-feature-not-isolated');
  }
}
export async function openCodexProfile(
  command: CodexCommand,
  profile: CodexOwnedProfile,
  signal?: AbortSignal,
  expectedVersion?: string,
  requestTimeoutMs?: number,
): Promise<CodexStdioConnection> {
  const version = expectedVersion ?? (await codexVersion(command, profile.env, signal));
  const protocolIdentity = await qualifyCodexPublicProtocol(command, profile, signal);
  const argv = (paths: readonly string[]) => [
    'app-server',
    '--stdio',
    '--strict-config',
    ...CODEX_ISOLATION_OVERRIDES.flatMap((value) => ['-c', value]),
    '-c',
    `skills.config=[${paths.map((value) => `{path=${JSON.stringify(value)},enabled=false}`).join(',')}]`,
  ];
  // requestTimeoutMs：测试通道可注入负载容忍的单请求预算（生产默认 15s/45s 不变，
  // 2026-10-20 依赖现代化——全量并发下真实子进程 RPC 偶发超 15s 致 discover 降级）。
  let rpc = new CodexStdioConnection(command, argv([]), profile.cwd, profile.env, requestTimeoutMs);
  try {
    await initializeCodex(rpc, profile, signal, version);
    const paths = codexSkillPaths(await rpc.request('skills/list', {}, signal), false);
    await rpc.close();
    rpc = new CodexStdioConnection(
      command,
      argv(paths),
      profile.cwd,
      profile.env,
      requestTimeoutMs,
    );
    await initializeCodex(rpc, profile, signal, version);
    await qualifyCodexProfile(rpc, profile, signal);
    rpc.protocolIdentity = protocolIdentity;
    return rpc;
  } catch (error) {
    await rpc.close();
    throw error;
  }
}
