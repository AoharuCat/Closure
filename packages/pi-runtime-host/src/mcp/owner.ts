// ── MR-2 M2_BINDING：McpConnectionOwner（连接所有权/generation/单飞/排空，产品装配）──
//
// 来源：M2_MECHANICAL 已接受候选模块 mcp-owner.ts（243/0 机械验证基础），按
// production-adoption-map 落点（import 路径改为产品形态）。
//
// 契约（design.md 宿主合同 #1）：
// - canonical key = project/trust scope + serverId + config revision。同一 key 的
//   owner 独占 client/transport/provider/controllers/listeners；不同 owner 不共享
//   可变 store/client（显式 trust sharing 才是后续集成的事，这里不做）。
// - generation 单调递增：每次（重）连接成功 +1。invalidate（revoke/config 变更/
//   项目关闭/断线）后旧 generation 不可派发——dispatch guard 在 send 前复验，
//   过期即拒（这是「等 OAuth/确认/重连后及 send 前复验」的机械层承载点）。
// - connect 单飞：并发 connect 复用同一 promise，不重复 spawn/握手。
// - shutdown：等待在途派发排空（有界）再 close transport/client；关闭后一切
//   派发 fail closed。close 语义（SDK：排空 pending→close）由 owner 编排。
// - 状态只报告事实：negotiatedEra/serverVersion 来自 SDK 实际协商结果
//   （getProtocolEra/getServerVersion），不凭 LATEST_PROTOCOL_VERSION 常量猜。
import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Transport } from '@modelcontextprotocol/client';
import {
  hydrateLinuxProcessPath as ensureLinuxShellEnvHydrated,
  getLinuxStaticUserBinDirs,
  mergeLinuxPathWithUserBins,
} from '@closure/shell-core/platform/adapter/linux/shellEnv';
import type { McpHttpConfig, McpStdioConfig } from './config';
import { getCachedDarwinHydratedPath as getHydratedPosixPath } from '@closure/shell-core/platform/adapter/darwin/shellPath';

/** owner 层错误：reason 区分失败类别（不把 stale 说成网络错误）。 */
export class McpOwnerError extends Error {
  readonly reason:
    | 'stale-generation'
    | 'invalidated'
    | 'closed'
    | 'connect-failed'
    | 'drain-timeout';
  readonly connectionGeneration: number;
  constructor(
    reason: McpOwnerError['reason'],
    message: string,
    connectionGeneration: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'McpOwnerError';
    this.reason = reason;
    this.connectionGeneration = connectionGeneration;
  }
}

export interface McpOwnerKey {
  projectPath: string;
  trustScope: string;
  serverId: string;
  configRevision: string;
}

/** canonical key（registry/去重用；内容相同即同 owner 身份）。 */
export function canonicalOwnerKey(key: McpOwnerKey): string {
  return JSON.stringify([key.projectPath, key.trustScope, key.serverId, key.configRevision]);
}

export type McpOwnerState = 'idle' | 'connecting' | 'connected' | 'invalidated' | 'closed';

export interface McpOwnerStatus {
  serverId: string;
  state: McpOwnerState;
  connectionGeneration: number;
  /** SDK 实际协商出的协议时代（legacy / 现代修订串）——事实，非配置猜测。 */
  negotiatedEra?: string;
  serverVersion?: { name?: string; version?: string };
  /** stdio 直系子进程 PID（进程树身份验证的输入；HTTP 无此项）。 */
  childPid?: number;
  inFlightDispatches: number;
}

/** 一次成功（重）连接后 owner 持有的句柄集。 */
export interface OwnedConnection {
  client: Client;
  transport: Transport;
  /** transport 的 close（stdio 含直系 reap；SDK close 语义）。不抛（幂等收尾）。 */
  closeTransport: () => Promise<void>;
  /** stdio 才有：直系 PID。 */
  childPid?: number;
  /** transport 侧 close/error 通知（断线自动 invalidate 的挂点）。 */
  onClosed: (hook: () => void) => void;
}

/** 连接工厂：由 shell 装配注入（生产用本文件导出的 stdio/http 工厂；检查注入 fake）。 */
export type McpConnectionFactory = () => Promise<OwnedConnection>;

export interface McpConnectOptions {
  /** connect/握手总超时。 */
  connectTimeoutMs: number;
}

export interface McpShutdownOptions {
  /** 在途派发排空上限；超时仍关闭并报告 drain-timeout（不无限等）。 */
  drainTimeoutMs: number;
}

/**
 * 每 (project, trustScope, serverId, configRevision) 一个实例。
 * 线程模型：单事件循环内使用；所有方法非重入安全靠内部状态机保证。
 */
export class McpConnectionOwner {
  private state: McpOwnerState = 'idle';
  private generation = 0;
  /** 内部连接代次：每次 connect/invalidate/shutdown 递增，防止过期连接复活或覆写终态。 */
  private connectGen = 0;
  private connection: OwnedConnection | undefined;
  /** 已创建但尚未经 shutdown 关闭的句柄（含 invalidate/disconnect/in-flight connect 留存）。 */
  private readonly unclosedConnections = new Set<OwnedConnection>();
  /** 单句柄幂等关闭 promise 缓存，防止并发关闭同一 transport/client。 */
  private readonly closePromises = new WeakMap<OwnedConnection, Promise<void>>();
  private pendingConnect: Promise<void> | undefined;
  private shutdownPromise: Promise<{ drained: boolean; generation: number }> | undefined;
  private inFlight = 0;
  private closedHookRun = false;
  private readonly statusCache: {
    negotiatedEra?: string;
    serverVersion?: { name?: string; version?: string };
  } = {};

  constructor(
    readonly key: McpOwnerKey,
    private readonly connectFactory: McpConnectionFactory,
  ) {}

  get currentGeneration(): number {
    return this.generation;
  }

  /** 单飞连接。并发调用复用同一 promise；仅在本代仍为 connecting 时失败回到 idle。 */
  async connect(options: McpConnectOptions): Promise<McpOwnerStatus> {
    if (this.state === 'closed')
      throw new McpOwnerError('closed', 'owner 已关闭，不能重连（需新建 owner）', this.generation);
    if (this.state === 'invalidated')
      throw new McpOwnerError(
        'invalidated',
        'owner 已失效（config/revoke/断线），不能复用（需新建 owner）',
        this.generation,
      );
    if (this.state === 'connected') return this.status(); // 已连接：幂等返回，不覆盖旧 transport（泄漏防线）
    if (this.pendingConnect) {
      await this.pendingConnect;
      return this.status();
    }
    this.state = 'connecting';
    const myGen = ++this.connectGen;
    const attempt = (async () => {
      let conn: OwnedConnection | undefined;
      try {
        conn = await this.connectFactory();
        this.unclosedConnections.add(conn);
        const stateAfterFactory = this.getState();
        if (this.connectGen !== myGen || stateAfterFactory !== 'connecting') {
          await this.closeOwnedConnectionSafe(conn);
          throw new McpOwnerError(
            stateAfterFactory === 'closed' ? 'closed' : 'invalidated',
            `连接创建期间 owner 已变为 ${stateAfterFactory}，已回收连接`,
            this.generation,
          );
        }
        await withTimeout(
          conn.client.connect(conn.transport),
          options.connectTimeoutMs,
          'connect/握手超时',
        );
        const stateAfterHandshake = this.getState();
        if (this.connectGen !== myGen || stateAfterHandshake !== 'connecting') {
          await this.closeOwnedConnectionSafe(conn);
          throw new McpOwnerError(
            stateAfterHandshake === 'closed' ? 'closed' : 'invalidated',
            `握手期间 owner 已变为 ${stateAfterHandshake}，已回收连接`,
            this.generation,
          );
        }
        const attached = conn;
        this.connection = attached;
        this.generation += 1; // 单调递增；旧 generation 全部作废
        this.state = 'connected';
        this.closedHookRun = false;
        attached.onClosed(() => {
          if (this.closedHookRun) return;
          this.closedHookRun = true;
          if (this.state === 'connected' && this.connection === attached) {
            // 断线事实：立即失效（旧 generation 不可派发），保留句柄在 unclosedConnections 供 shutdown 清理。
            this.state = 'invalidated';
            this.connectGen += 1;
            this.unclosedConnections.add(attached);
            this.connection = undefined;
          }
        });
      } catch (error: unknown) {
        if (conn && this.connection !== conn) {
          await this.closeOwnedConnectionSafe(conn);
        }
        // 仅在本代仍处于 connecting 时回退 idle，绝不把 invalidated/closed 覆写回 idle。
        if (this.getState() === 'connecting' && this.connectGen === myGen) {
          this.state = 'idle';
        }
        throw error;
      }
    })();
    this.pendingConnect = attempt;
    try {
      await attempt;
    } finally {
      if (this.pendingConnect === attempt) {
        this.pendingConnect = undefined;
      }
    }
    return this.status();
  }

  /** dispatch guard：send 前复验当前权（generation 新鲜 + 已连接）。 */
  beginDispatch(): { connectionGeneration: number; client: Client } {
    if (this.state === 'closed')
      throw new McpOwnerError('closed', 'owner 已关闭，拒绝派发', this.generation);
    if (this.state === 'invalidated')
      throw new McpOwnerError(
        'invalidated',
        '连接已失效，拒绝派发（旧 generation 不可用）',
        this.generation,
      );
    if (this.state !== 'connected' || this.connection === undefined) {
      throw new McpOwnerError('connect-failed', '未连接', this.generation);
    }
    this.inFlight += 1;
    return { connectionGeneration: this.generation, client: this.connection.client };
  }

  /** 派发结束（成功/失败都调）。与 beginDispatch 配对。 */
  endDispatch(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  /**
   * 外部强制失效（config 变更/revoke/项目关闭前的中间态）。保留待关闭句柄在
   * `unclosedConnections` 供 `shutdown()` 排空后回收（严禁未关即丢弃句柄），
   * 并递增 `connectGen` 阻止在途 `connect()` 复活或覆写状态。
   */
  invalidate(reason: string): void {
    if (this.state === 'closed') return;
    this.state = 'invalidated';
    this.connectGen += 1;
    if (this.connection) {
      this.unclosedConnections.add(this.connection);
      this.connection = undefined; // 仅断派发权，句柄仍由 unclosedConnections 持有至 shutdown 关闭
    }
    void reason;
  }

  /** 关闭：排空在途 → close 全部已创建 transport/client（含 invalidated/in-flight）→ 终态 closed。并发重入严格等待首轮收口。 */
  shutdown(options: McpShutdownOptions): Promise<{ drained: boolean; generation: number }> {
    if (this.shutdownPromise) {
      const previous = this.shutdownPromise;
      if (this.connection === undefined && this.unclosedConnections.size === 0) {
        return previous;
      }
      const chained = (async () => {
        await previous.catch(() => undefined);
        return this.runShutdownPass(options);
      })();
      this.shutdownPromise = chained;
      return chained;
    }
    const first = this.runShutdownPass(options);
    this.shutdownPromise = first;
    return first;
  }

  private async runShutdownPass(
    options: McpShutdownOptions,
  ): Promise<{ drained: boolean; generation: number }> {
    const toClose = new Set<OwnedConnection>(this.unclosedConnections);
    if (this.connection) toClose.add(this.connection);
    this.state = 'closed';
    this.connectGen += 1;
    this.connection = undefined;
    this.unclosedConnections.clear();
    this.pendingConnect = undefined;

    const deadline = Date.now() + options.drainTimeoutMs;
    while (this.inFlight > 0 && Date.now() < deadline) {
      await delay(25);
    }
    const drained = this.inFlight === 0;

    let closeError: unknown;
    for (const conn of toClose) {
      try {
        await this.closeOwnedConnection(conn);
      } catch (err) {
        closeError ??= err;
      }
    }
    if (closeError !== undefined) {
      throw closeError;
    }
    if (!drained) {
      throw new McpOwnerError(
        'drain-timeout',
        `排空超时（仍有 ${this.inFlight} 个在途派发；transport 已关闭）`,
        this.generation,
      );
    }
    return { drained, generation: this.generation };
  }

  private getState(): McpOwnerState {
    return this.state;
  }

  private closeOwnedConnection(conn: OwnedConnection): Promise<void> {
    this.unclosedConnections.delete(conn);
    let pending = this.closePromises.get(conn);
    if (!pending) {
      pending = (async () => {
        try {
          await conn.closeTransport();
        } finally {
          await conn.client.close().catch(() => undefined);
        }
      })();
      this.closePromises.set(conn, pending);
    }
    return pending;
  }

  private async closeOwnedConnectionSafe(conn: OwnedConnection): Promise<void> {
    try {
      await this.closeOwnedConnection(conn);
    } catch {
      // 清理失败不覆盖原始错误或产生未捕获拒绝。
    }
  }

  /** 事实快照（era/serverVersion 每次重连后刷新）。 */
  status(): McpOwnerStatus {
    const base: McpOwnerStatus = {
      serverId: this.key.serverId,
      state: this.state,
      connectionGeneration: this.generation,
      inFlightDispatches: this.inFlight,
      ...(this.connection?.childPid !== undefined ? { childPid: this.connection.childPid } : {}),
    };
    if (this.state === 'connected' && this.connection) {
      try {
        const era = this.connection.client.getProtocolEra?.();
        if (typeof era === 'string') this.statusCache.negotiatedEra = era;
      } catch {
        /* era 未协商（极端早期）——保留上次事实 */
      }
      try {
        const sv = this.connection.client.getServerVersion?.();
        if (sv)
          this.statusCache.serverVersion = {
            ...(sv.name !== undefined ? { name: sv.name } : {}),
            ...(sv.version !== undefined ? { version: sv.version } : {}),
          };
      } catch {
        /* 同上 */
      }
    }
    return {
      ...base,
      ...(this.statusCache.negotiatedEra !== undefined
        ? { negotiatedEra: this.statusCache.negotiatedEra }
        : {}),
      ...(this.statusCache.serverVersion !== undefined
        ? { serverVersion: this.statusCache.serverVersion }
        : {}),
    };
  }
}

// ─── 生产 transport/client 工厂（protocolMode 决策的唯一落点） ───

export interface StdioClientOptions {
  /** stderr 输出收集（诊断；SDK 默认 inherit，这里默认 pipe 由 shell 决定去留）。 */
  stderr?: 'pipe' | 'inherit';
  /** 进程额外上限（字节）。 */
  maxBufferSize?: number;
  /** listTools 等聚合动词的页数上限（有界分页；默认 8——防循环 cursor 放大）。 */
  listMaxPages?: number;
}

function isLinuxExecutableFileSync(filePath: string): boolean {
  try {
    const resolved = realpathSync(filePath);
    if (!statSync(resolved).isFile()) return false;
    accessSync(resolved, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a Linux stdio MCP environment while strictly preserving `config.env` allowlist
 * discipline: only enriches `PATH` (from hydrated PATH + static user bins + resolved command bin dir)
 * without leaking unrelated `process.env` secrets or shell functions (`() {`).
 */
export function resolveLinuxStdioEnv(
  command: string,
  configEnv: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  home?: string,
): Record<string, string> {
  const env: Record<string, string> = { ...configEnv };
  const rawSeedPath = configEnv.PATH ?? baseEnv.PATH ?? '';
  const mergedPath = mergeLinuxPathWithUserBins(rawSeedPath, home);
  const delimiter =
    mergedPath.includes(';') ||
    (process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(rawSeedPath))
      ? ';'
      : ':';
  const dirs = mergedPath
    .split(delimiter)
    .filter((entry) => entry.length > 0 && !/[\0\r\n]/.test(entry));
  const extraDirs: string[] = [];

  const trimmedCommand = command.trim();
  if (trimmedCommand) {
    if (path.isAbsolute(trimmedCommand) || trimmedCommand.includes('/')) {
      const commandDir = trimmedCommand.startsWith('/')
        ? path.posix.dirname(trimmedCommand)
        : path.dirname(trimmedCommand);
      if (commandDir) extraDirs.push(commandDir);
    } else {
      const probeDirs = [...new Set([...dirs, ...getLinuxStaticUserBinDirs(home)])];
      for (const dir of probeDirs) {
        const candidate = dir.startsWith('/')
          ? path.posix.join(dir, trimmedCommand)
          : path.join(dir, trimmedCommand);
        if (isLinuxExecutableFileSync(candidate)) {
          extraDirs.push(dir);
          try {
            const realDir = path.dirname(realpathSync(candidate));
            if (realDir && realDir !== dir) extraDirs.push(realDir);
          } catch {
            // Keep candidate dir.
          }
          break;
        }
      }
    }
  }

  const finalPath = [...new Set([...dirs, ...extraDirs])].join(delimiter);
  if (finalPath && !/^\s*\(\s*\)\s*\{/.test(finalPath)) {
    env.PATH = finalPath;
  }
  return env;
}

/**
 * stdio 连接工厂。protocolMode 只允许 'legacy'（现代 stdio auto/pin 在 E11
 * 进程树验证前策略关闭——配置层已强制，这里二次防御）。env 是显式 allowlist
 * （SDK 自身 merge getDefaultEnvironment 的 Windows 安全子集）。windowsHide
 * 由 SDK 按平台自动置位（win32 隐藏启动）。
 */
export async function createStdioConnection(
  config: McpStdioConfig,
  options: StdioClientOptions = {},
): Promise<OwnedConnection> {
  if (config.protocolMode !== 'legacy') {
    throw new McpOwnerError(
      'connect-failed',
      `stdio protocolMode=${String(config.protocolMode)} 未获策略放行（仅 legacy）`,
      0,
    );
  }
  let stdioEnv = config.env;
  if (process.platform === 'linux') {
    await ensureLinuxShellEnvHydrated();
    stdioEnv = resolveLinuxStdioEnv(config.command, config.env);
  }
  const client = new Client(
    { name: 'orison-shell', version: '0.0.0-mr2' },
    {
      versionNegotiation: { mode: 'legacy' },
      inputRequired: { autoFulfill: false },
      listMaxPages: options.listMaxPages ?? 8,
    },
  );
  const hydratedPath =
    process.platform === 'darwin'
      ? getHydratedPosixPath({ ...process.env, ...config.env })
      : undefined;
  const effectiveEnv = hydratedPath ? { ...(config.env ?? {}), PATH: hydratedPath } : stdioEnv;
  const transport = new StdioClientTransport({
    command: config.command,
    args: config.args,
    env: effectiveEnv, // SDK merge getDefaultEnvironment()（有界安全子集）+ Linux/macOS GUI PATH 水合
    ...(config.cwd ? { cwd: config.cwd } : {}),
    stderr: options.stderr ?? 'pipe',
    ...(options.maxBufferSize !== undefined ? { maxBufferSize: options.maxBufferSize } : {}),
  });
  return {
    client,
    transport,
    closeTransport: async () => {
      await transport.close(); // stdin.end → 2s → SIGTERM → 2s → SIGKILL（直系）
    },
    get childPid(): number | undefined {
      return transport.pid ?? undefined;
    },
    onClosed: (hook) => {
      transport.onclose = () => hook();
      transport.onerror = () => hook();
    },
  };
}

/** SDK FetchLike 的最小结构形状（scoped 网络工厂产物；避免 deep import 具体类型）。 */
export type McpFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface HttpClientOptions {
  authProvider?: unknown;
  fetch?: McpFetchLike;
  requestInit?: Record<string, unknown>;
  /** listTools 等聚合动词的页数上限（有界分页；默认 8——防循环 cursor 放大）。 */
  listMaxPages?: number;
}

/**
 * HTTP 连接工厂。protocolMode 'auto'：SDK 有界 probe（server/discover）→ 现代协商；
 * legacy 端点安全回落 initialize（HTTP silence = 失败，不猜）。fetch 由 shell
 * scoped 网络工厂注入（见 scopedFetch.ts）；authProvider 见 oauthProvider.ts。
 */
export async function createHttpConnection(
  config: McpHttpConfig,
  options: HttpClientOptions = {},
): Promise<OwnedConnection> {
  if (config.protocolMode !== 'auto') {
    throw new McpOwnerError(
      'connect-failed',
      `http protocolMode=${String(config.protocolMode)} 未获策略放行（仅 auto）`,
      0,
    );
  }
  const client = new Client(
    { name: 'orison-shell', version: '0.0.0-mr2' },
    {
      versionNegotiation: { mode: 'auto' },
      inputRequired: { autoFulfill: false },
      listMaxPages: options.listMaxPages ?? 8,
    },
  );
  const transportOpts: Record<string, unknown> = {};
  if (options.authProvider) transportOpts['authProvider'] = options.authProvider;
  if (options.fetch) transportOpts['fetch'] = options.fetch;
  if (options.requestInit) transportOpts['requestInit'] = options.requestInit;
  const transport = new StreamableHTTPClientTransport(
    new URL(config.url),
    transportOpts as ConstructorParameters<typeof StreamableHTTPClientTransport>[1],
  );
  return {
    client,
    transport,
    closeTransport: async () => {
      await transport.close();
    },
    onClosed: (hook) => {
      transport.onclose = () => hook();
      transport.onerror = () => hook();
    },
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new McpOwnerError('connect-failed', `${label}（>${ms}ms）`, 0)),
      ms,
    );
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
