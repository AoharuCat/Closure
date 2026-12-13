import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
// ── MR-3 D5（mr3-d5 唯一集成 owner；root Decision 2）：normal bootstrap 私有档隔离缝 ──
//
// 合同：research/d5-normal-consumer-migration/interface-contract.md §5b（2026-10-06
// root original-scope correction 后冻结）+ §5f.4（2026-10-07 效应前校验/capability
// scope 增量）。ENV-only 重定向 / D0 wrapper / 观察泄漏后
// 重试都**不是**安全验收——本缝是生产 main 自有的最小 process-local bootstrap：
// Electron app.setPath + 进程 env 重定向 + 私有目录内 prewrite admission 日志，
// 在任何 writer/import 副作用（logger 落盘 / db 打开 / indexer / watcher / 子进程 /
// 凭据 provider）之前执行。
//
// **执行位（no-final recovery 增量，2026-10-06）**：本模块在自身模块体内执行
// bootstrap（见文件尾 `privateProfileBootstrapResult`）。bootstrapEntry.ts
// 先执行本模块，再动态加载业务 index；CJS bundle 的外部 require 提升
// 不再跨越这个入口边界。本模块自身只 import electron + node 内建
// （无任何项目内依赖），electron 模块加载不写用户路径（Chromium 目录在 ready 后
// 首用才建），node 内建无副作用。
//
// 语义：
// - ORISON_PRIVATE_PROFILE 未设（= 一切正常安装/开发运行）→ 立即返回 {active:false}，
//   零路径/env/文件效应——正常缺省字节级保持。
// - 已设（= 显式私有档资格运行，测试/验收固定装置）→
//   1) mkdir 私有档根；
//   2) app.setPath：userData/sessionData/appData/home/documents/logs/crashDumps/temp
//      指向私有档内对应子目录（Electron 全部路径 API 经 app.getPath 解析到私有档）；
//   3) 进程 env 同步重定向：USERPROFILE/HOME/APPDATA/LOCALAPPDATA/TEMP/TMP——
//      os.homedir()/os.tmpdir() 与一切经 env 展开 `~` 的第三方路径（isomorphic-git、
//      ~/.orison 注册库、agy bridge 假宿、CLI 子进程继承）全部落私有档；
//   4) 写 `<profile>/bootstrap-admission.json`（同步、先于返回）：pid/时间/env 键/
//      各 path 解析终值——后续任何写效应发生前的**prewrite admission 证据**（root：
//   App 真跑前须先示 supported private path/resource/child/credential 范围）。
//
// 刻意不做的事：不克隆/复制任何真用户数据（无 live-lock copy）；不继承用户凭据
//（模型 key 由私有档 userData 内配置显式提供，缺 = 零 key 零网络）；不触碰全局
// config/install；子进程不经改造即继承重定向后的 env（spawn 默认 inherit）。

import { app, shell } from 'electron';
import { spawn, type SpawnOptions } from 'node:child_process';
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix as pathPosix, resolve } from 'node:path';
import { normalizeUnicodePath } from '@closure/shared-contracts';
import { isMacosSystemRootSymlinkAlias } from '../platform/macosPath';

/** 重定向的 Electron app 路径键（全部 setPath 合法且为本应用自有写面）。 */
const APP_PATH_KEYS = [
  'userData',
  'sessionData',
  'appData',
  'home',
  'documents',
  'logs',
  'crashDumps',
  'temp',
] as const;

/** 重定向的进程 env 键（os.homedir/os.tmpdir/XDG/~ 展开/子进程继承面）。 */
const ENV_KEYS = [
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
] as const;

// ── §5f.4（root 已批最小 process-local normal-bootstrap 缝）：pre-consumer 校验 ──
//
// 在**任何**效应（首个 mkdir/setPath/env 重写/admission 写）之前执行；不支持/
// 不完整的准备以带 `closure-private-profile:` 前缀的 typed throw 拒（fail-closed
// 零效应——半途 mkdir 后抛出不是安全失败）。消费 Codex startup findings
// （codex-private-startup-effects-20261006）：(a) 根 realpath 包含性——bootstrap
// 自身不拒绝 junction/symlink 祖先，此缝补上（最近既有祖先 realpath 必须等于
// 其词法路径；不存在尾段无 junction 可言）；(b) ORISON_LOG_DIR 优先级高于重
// 定向 homedir（logger.ts）——设置时必须解析进私有根，否则 typed 拒。
// 其余缺口（网络拒止/子进程 env/cwd/executable 收敛/OS keyring 身份/preparation
// 进程作用域）当前生产面不存在支持的控制——capabilityScope 如实记录 notProvided，
// 不发明假装支持的旗标（见 admission JSON）。

const pathEquals = (
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean => {
  const normA = normalizeUnicodePath(a);
  const normB = normalizeUnicodePath(b);
  return platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
};

const pathContains = (
  parent: string,
  child: string,
  platform: NodeJS.Platform = process.platform,
): boolean => {
  if (pathEquals(child, parent, platform)) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  return (
    child.length > parent.length &&
    pathEquals(child.slice(0, parent.length + 1), `${parent}${sep}`, platform)
  );
};

export interface ValidatePrivateProfileRootOptions {
  readonly platform?: NodeJS.Platform;
  readonly realpathSync?: (p: string) => string;
}

/**
 * 私有档根 realpath 包含性校验（§5f.4，效应前）：最近既有祖先的 realpath 必须
 * 等于其词法路径（macOS 仅额外放行系统根别名 `/tmp`↔`/private/tmp`、`/var`↔`/private/var`、`/etc`↔`/private/etc`）——
 * 普通 junction/symlink 祖先 ⇒ typed throw（拒绝该根，零效应）。
 * 不存在的尾段目录无 junction 可言（创建路径由本 bootstrap 的 mkdir 落定）。
 * 导出供独立验证 fixture 直接调用（junction 固定装置）。
 */
export function validatePrivateProfileRoot(
  profileDir: string,
  options?: ValidatePrivateProfileRootOptions,
): void {
  const effectivePlatform = options?.platform ?? process.platform;
  const realpathFn = options?.realpathSync ?? ((p: string) => realpathSync(p));
  const usePosix = effectivePlatform !== 'win32' && profileDir.startsWith('/');
  const resolved = usePosix ? pathPosix.resolve(profileDir) : resolve(profileDir);
  let probe = resolved;
  for (;;) {
    let real: string;
    try {
      real = realpathFn(probe);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = usePosix ? pathPosix.dirname(probe) : dirname(probe);
        if (pathEquals(parent, probe, effectivePlatform)) break; // 文件系统根仍未命中：退化环境，词法包含即放行
        probe = parent;
        continue;
      }
      throw err; // EACCES 等：效应前 typed 失败
    }
    if (
      !pathEquals(real, probe, effectivePlatform) &&
      !isMacosSystemRootSymlinkAlias(probe, real, effectivePlatform)
    ) {
      throw new Error(
        `closure-private-profile: root ${resolved} fails realpath containment (${probe} resolves to ${real}; junction/symlink ancestry refused) — refusing before any effect`,
      );
    }
    break;
  }
}

/**
 * ORISON_LOG_DIR 包含性校验（§5f.4，效应前）：logger 侧该 env 优先于重定向后的
 * homedir——设置时必须解析进私有根，否则 typed throw（零效应）。返回归一结果供
 * admission capabilityScope 记录（'unset' = 未设置，logger 落重定向 homedir）。
 */
export function validatePrivateProfileLogDir(
  profileDir: string,
  logDir: string | undefined,
): 'unset' | 'within' {
  if (logDir === undefined || logDir.trim() === '') return 'unset';
  const resolvedRoot = resolve(profileDir);
  const resolvedLog = resolve(logDir.trim());
  if (!pathContains(resolvedRoot, resolvedLog)) {
    throw new Error(
      `closure-private-profile: ORISON_LOG_DIR ${resolvedLog} resolves outside the private root ${resolvedRoot} (its logger priority escapes the redirected homedir) — refusing before any effect`,
    );
  }
  return 'within';
}

export interface PrivateProfileBootstrapResult {
  readonly active: boolean;
  /** 私有档根（active 时绝对路径）。 */
  readonly profileDir?: string;
  /** admission 日志路径（active 时已同步写就，先于任何后续写效应）。 */
  readonly admissionLogPath?: string;
  /** 各 app 路径解析终值（active 时；admission 日志同内容）。 */
  readonly resolvedPaths?: Record<string, string>;
}

const ALLOWED_EXTERNAL_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validate external URL before handing it to an OS URL launcher (`shell: false`).
 * Restricts protocol to `http:` / `https:` / `mailto:`, rejects control characters,
 * quotes, and leading dashes that could otherwise act as CLI flags.
 */
export function validateExternalOpenUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string') {
    throw new Error('closure-private-profile: external URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes('"')
  ) {
    throw new Error('closure-private-profile: refused unsafe external URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('closure-private-profile: invalid external URL');
  }
  if (!ALLOWED_EXTERNAL_URL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`closure-private-profile: disallowed external URL protocol ${parsed.protocol}`);
  }
  const normalized = parsed.href;
  if (
    !normalized ||
    normalized.startsWith('-') ||
    CONTROL_CHAR_RE.test(normalized) ||
    normalized.includes('"')
  ) {
    throw new Error('closure-private-profile: refused normalized external URL');
  }
  return normalized;
}

/**
 * Build a `shell: false` OS launcher command for an already-validated external URL.
 */
export function buildExternalOpenCommand(
  safeUrl: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === 'win32') {
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', safeUrl] };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: ['--', safeUrl] };
  }
  return { command: 'xdg-open', args: [safeUrl] };
}

/**
 * Construct a child-process env snapshot restoring host ENV_KEYS without mutating `process.env`.
 */
export function buildHostExternalEnv(
  envBefore: Readonly<Record<string, string | undefined>>,
  currentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const hostEnv: NodeJS.ProcessEnv = { ...currentEnv };
  for (const key of ENV_KEYS) {
    const hostVal = envBefore[key];
    if (hostVal === undefined) {
      delete hostEnv[key];
    } else {
      hostEnv[key] = hostVal;
    }
  }
  return hostEnv;
}

export interface ExternalOpenChildLike {
  once(event: 'error', listener: (err: Error) => void): unknown;
  once(event: 'spawn', listener: () => void): unknown;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  off?(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  removeListener?(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  unref(): unknown;
}

export type ExternalOpenSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ExternalOpenChildLike;

export interface ExternalOpenErrorOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Format an actionable error message when launching an external browser fails on Linux
 * (e.g. missing `xdg-open` / `xdg-utils` or headless session without DISPLAY/WAYLAND_DISPLAY).
 */
export function formatLinuxExternalOpenFailure(
  safeUrl: string,
  err: unknown,
  options?: ExternalOpenErrorOptions,
): string {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const errnoCode = (err as NodeJS.ErrnoException | undefined)?.code;
  const rawDetail = err instanceof Error ? err.message : String(err ?? 'unknown error');
  if (platform === 'linux') {
    const isHeadless = !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
    const isMissingXdgOpen = errnoCode === 'ENOENT' || /\bENOENT\b/i.test(rawDetail);
    if (isHeadless) {
      return `[EXTERNAL_OPEN_LINUX_HEADLESS] Cannot launch an external browser on Linux because no desktop session (DISPLAY / WAYLAND_DISPLAY) is active. Please open this URL manually in your browser: ${safeUrl}`;
    }
    if (isMissingXdgOpen) {
      return `[EXTERNAL_OPEN_XDG_OPEN_MISSING] Cannot launch an external browser on Linux because "xdg-open" (xdg-utils) is missing. Install xdg-utils or open this URL manually in your browser: ${safeUrl}`;
    }
    return `[EXTERNAL_OPEN_LINUX_FAILED] Failed to launch external browser via xdg-open on Linux (${rawDetail}). Please open this URL manually in your browser: ${safeUrl}`;
  }
  return rawDetail || `Failed to open external URL: ${safeUrl}`;
}

/**
 * Create a `shell.openExternal` replacement for private-profile sessions that NEVER mutates
 * global `process.env`. Spawns the OS URL launcher directly with `env: hostEnv` and `shell: false`,
 * falling back to `origOpenExternal` (still without mutating `process.env`) only if direct spawn fails.
 */
export function createPrivateProfileOpenExternal(
  envBefore: Readonly<Record<string, string | undefined>>,
  origOpenExternal?: typeof shell.openExternal,
  options?: {
    spawnExternal?: ExternalOpenSpawner;
    platform?: NodeJS.Platform;
    currentEnv?: NodeJS.ProcessEnv;
    linuxExitGraceMs?: number;
  },
): typeof shell.openExternal {
  const spawnExternal: ExternalOpenSpawner =
    options?.spawnExternal ?? ((cmd, args, spawnOpts) => spawn(cmd, args, spawnOpts));
  const platform = options?.platform ?? process.platform;
  const linuxExitGraceMs = options?.linuxExitGraceMs ?? 500;

  return async (url, openOptions) => {
    const safeUrl = validateExternalOpenUrl(url);
    const hostEnv = buildHostExternalEnv(envBefore, options?.currentEnv);
    if (platform === 'linux' && !hostEnv.DISPLAY?.trim() && !hostEnv.WAYLAND_DISPLAY?.trim()) {
      throw new Error(
        formatLinuxExternalOpenFailure(safeUrl, new Error('no desktop session'), {
          platform,
          env: hostEnv,
        }),
      );
    }
    const { command, args } = buildExternalOpenCommand(safeUrl, platform);

    try {
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        let settled = false;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        let child: ExternalOpenChildLike;
        try {
          child = spawnExternal(command, args, {
            env: hostEnv,
            shell: false,
            stdio: 'ignore',
            detached: true,
            windowsHide: true,
          });
        } catch (err) {
          rejectSpawn(err);
          return;
        }
        const clearTimer = () => {
          if (graceTimer !== undefined) {
            clearTimeout(graceTimer);
            graceTimer = undefined;
          }
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          clearTimer();
          if (settled) return;
          settled = true;
          if (code === 0) resolveSpawn();
          else
            rejectSpawn(
              new Error(
                `${command} exited with ${code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`}`,
              ),
            );
        };
        if (platform === 'linux') child.once('exit', onExit);
        child.once('error', (err) => {
          clearTimer();
          if (settled) return;
          settled = true;
          rejectSpawn(err);
        });
        child.once('spawn', () => {
          if (settled) return;
          try {
            child.unref();
          } catch {
            /* Best-effort unref in stubbed test processes. */
          }
          if (platform !== 'linux') {
            settled = true;
            resolveSpawn();
            return;
          }
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            child.off?.('exit', onExit) ?? child.removeListener?.('exit', onExit);
            if (settled) return;
            settled = true;
            resolveSpawn();
          }, linuxExitGraceMs);
          (graceTimer as { unref?: () => void }).unref?.();
        });
      });
    } catch (spawnErr) {
      if (origOpenExternal) {
        try {
          return await origOpenExternal(safeUrl, openOptions);
        } catch (fallbackErr) {
          if (platform === 'linux') {
            throw new Error(
              formatLinuxExternalOpenFailure(safeUrl, spawnErr ?? fallbackErr, {
                platform,
                env: hostEnv,
              }),
            );
          }
          throw fallbackErr;
        }
      }
      if (platform === 'linux') {
        throw new Error(
          formatLinuxExternalOpenFailure(safeUrl, spawnErr, { platform, env: hostEnv }),
        );
      }
      throw spawnErr;
    }
  };
}

export interface ApplyPrivateProfileBootstrapOptions {
  readonly spawnExternal?: ExternalOpenSpawner;
  readonly platform?: NodeJS.Platform;
}

/**
 * 应用私有档 bootstrap。必须在 app 'ready' 之前、任何写副作用之前调用（生产调用点：
 * main/index.ts 模块级，紧邻 app.whenReady 之前）。同步执行（bootstrap 位置无 await 窗）。
 */
export function applyPrivateProfileBootstrap(
  bootstrapOptions?: ApplyPrivateProfileBootstrapOptions,
): PrivateProfileBootstrapResult {
  const raw = readNamespaceEnvironment('PRIVATE_PROFILE');
  const logDir = readNamespaceEnvironment('LOG_DIR');
  if (raw === undefined || raw.trim().length === 0) {
    // electron-vite launches this package directly. Keep its existing development
    // app/keyring identity and Chromium profile when only the workspace scope
    // changes. Packaged Closure and explicit private profiles keep their paths.
    if (app.isPackaged === false && app.getName() === '@closure/desktop-shell') {
      app.setName('@orison/desktop-shell');
      const existingProfile = join(app.getPath('appData'), '@orison/desktop-shell');
      app.setPath('userData', existingProfile);
      app.setPath('sessionData', existingProfile);
    }
    return { active: false };
  }
  const profileDir = resolve(raw.trim());
  // §5f.4：效应前校验（根 realpath 包含 + ORISON_LOG_DIR 包含）——失败 = typed
  // throw，此时零 mkdir/零 setPath/零 env 重写/零 admission 写。
  validatePrivateProfileRoot(profileDir);
  const logDirContainment = validatePrivateProfileLogDir(profileDir, logDir);
  mkdirSync(profileDir, { recursive: true });

  const resolvedPaths: Record<string, string> = {};
  for (const key of APP_PATH_KEYS) {
    const dir = join(profileDir, key === 'userData' ? 'userData' : key);
    mkdirSync(dir, { recursive: true });
    app.setPath(key, dir);
    resolvedPaths[key] = app.getPath(key);
  }

  const envBefore: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    envBefore[key] = process.env[key];
    const dir = join(
      profileDir,
      key === 'USERPROFILE' || key === 'HOME' ? 'home' : key.toLowerCase(),
    );
    mkdirSync(dir, { recursive: true });
    process.env[key] = dir;
  }

  if (shell && typeof shell.openExternal === 'function') {
    const origOpenExternal = shell.openExternal.bind(shell);
    const openExternalWithHostEnv = createPrivateProfileOpenExternal(
      envBefore,
      origOpenExternal,
      bootstrapOptions,
    );
    try {
      shell.openExternal = openExternalWithHostEnv;
    } catch {
      Object.defineProperty(shell, 'openExternal', {
        value: openExternalWithHostEnv,
        configurable: true,
        writable: true,
      });
    }
  }

  const admissionLogPath = join(profileDir, 'bootstrap-admission.json');
  const admission = {
    kind: 'closure-private-profile-bootstrap',
    pid: process.pid,
    timestamp: new Date().toISOString(),
    envVar: 'CLOSURE_PRIVATE_PROFILE',
    profileDir,
    appPaths: resolvedPaths,
    envRedirect: Object.fromEntries(
      ENV_KEYS.map((key) => [key, { from: envBefore[key] ?? null, to: process.env[key] ?? null }]),
    ),
    // §5f.4：typed capability scope——进程内已绑定面 vs 明确不提供面（消费 Codex
    // startup findings；不发明假装支持的旗标）。
    capabilityScope: {
      processLocalBindings: {
        appPathKeys: [...APP_PATH_KEYS],
        envKeys: [...ENV_KEYS],
        privateRootRealpathContainment: true,
        closureLogDir: logDirContainment,
      },
      notProvided: [
        'network-deny: no app-wide no-network launch policy exists (research proxyMode off = direct, not deny; updater manual routes and explicit MCP connects remain reachable)',
        'child-process containment: spawned children inherit the redirected env only (PATH/HOMEDRIVE/HOMEPATH and MCP server command/env/cwd not constrained by this bootstrap)',
        'os-keyring isolation: safeStorage/OS credential services keep the same user identity',
        'preparation-process scope: pnpm/vite/install/rebuild run before this bootstrap and are not bound by it',
      ],
    },
    note: 'written synchronously before any writer/import side effect (prewrite admission evidence)',
  };
  writeFileSync(admissionLogPath, `${JSON.stringify(admission, null, 2)}\n`, 'utf8');
  if (envBefore.LOCALAPPDATA !== undefined) {
    process.env.LOCALAPPDATA = envBefore.LOCALAPPDATA;
  }

  return { active: true, profileDir, admissionLogPath, resolvedPaths };
}

// ── 模块体执行位（root Decision 2 + no-final recovery 增量）──
//
// bootstrapEntry.ts 在加载业务 index 前执行本模块；本 const 同步执行 bootstrap，
// 产物供 main 进程消费（whenReady startup log 等）。生产路径不再二次调用
// applyPrivateProfileBootstrap（幂等但无意义）；导出的函数保留给显式调用方与
// 独立验证 fixture（leaf C）。
//
// 测试/无 env 上下文 import 本模块：模块体执行一次 env 缺失早退（{active:false}
// 零效应），无任何污染。
export const privateProfileBootstrapResult: PrivateProfileBootstrapResult =
  applyPrivateProfileBootstrap();
