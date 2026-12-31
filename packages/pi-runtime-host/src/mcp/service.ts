// ── MR-2 M2_BINDING：项目级 MCP 服务装配（config→owner→discovery→catalog→
// Durable 绑定的唯一编排点）──
//
// 新模块（机械轮无对应物——assembly 是 Durable 面的新职责）。生命周期合同
// （m2-binding brief + durable-integration-contract「单一责任」）：
//
// - connect/discovery：owner 单飞连接 → 有界 listTools（client 的 listMaxPages
//   上限，不收敛 = LIST_PAGINATION_EXCEEDED → 连接失败，E04 纪律）→ catalog
//   快照事务原子 apply → authority manifest 登记 → 产出 pi-durable Extension
//   （MR-3 唯一集成 owner install；本服务不装 registry）。
// - 失效联动：connect/reconnect/config 变更/issuer 变更/remove/项目关闭 使
//   catalog、manifest 基础与未派发批准一起失效——catalog unregister/revision
//   递增、session 权限行重播（权限收紧）、决定撤销（revokeDecision）、OAuth
//   凭据失效（invalidateCredentials）、owner invalidate/shutdown、stdio 进程
//   树复查（creation identity 匹配才整树回收，E11；保守拒绝零副作用）。
// - 每次调用：恒经 durableBinding.executeMcpToolCall（准入→派发重验→I/O→结算）；
//   本文件的 dispatch 把 owner guard 拒绝映射为 pre-send-reject（dispatched:false，
//   零字节发出）。
// - 凭据：FileBackedCredentialStore（shell safeStorage codec 注入）——凭据
//   永不出 shell；网络：createScopedMcpFetch（origin allowlist + body cap）。
//
// 本服务不引入新的默认产品行为：装配由宿主（MR-3 集成/后续 app 门）显式触发。
import type { Extension } from '@earendil-works/pi-durable';
import type { Client, Tool } from '@modelcontextprotocol/client';
import type { ClosurePiAuthority } from '../runtime/piDurable/authority';
import type { PiGatewayServices } from '../runtime/piDurable/gatewayServices';
import {
  createHttpConnection,
  createStdioConnection,
  McpConnectionOwner,
  McpOwnerError,
  type McpOwnerKey,
  type McpOwnerStatus,
} from './owner';
import { ExternalToolCatalog, McpCatalogError, type CatalogToolEntry } from './catalog';
import {
  McpValidatedCaller,
  type McpCallAdmissionContext,
  type McpCallOutcome,
  type McpCallOptions,
} from './callWrapper';
import {
  parseProjectMcpJson,
  type McpHttpConfig,
  type McpStdioConfig,
  type MigratedServerConfig,
} from './config';
import {
  createScopedMcpFetch,
  DEFAULT_MCP_NETWORK_POLICY,
  type McpNetworkPolicy,
} from './scopedFetch';
import { HostOAuthProvider, type McpCredentialStore } from './oauthProvider';
import {
  createStrictMcpSecretCodec,
  FileBackedCredentialStore,
  type McpSecretCodec,
} from './oauthStore';
import {
  buildMcpToolExtension,
  cancelMcpSessionAuthority,
  executeMcpToolCall,
  recordMcpApproval,
  registerMcpToolManifests,
  revokeMcpApproval,
  type McpBoundOutcome,
  type McpDurableBindingDeps,
} from './durableBinding';
import {
  getProcessIdentity,
  isPidAliveWithIdentity,
  killProcessTree,
  snapshotProcesses,
} from './procTree';
import {
  getMcpPrompt,
  listMcpPrompts,
  listMcpResources,
  readMcpResource,
  type McpListLimits,
  type McpPromptEntry,
  type McpPromptView,
  type McpPromptGetEnvelope,
  type McpResourceEntry,
  type McpResourceOrigin,
  type McpResourceReadEnvelope,
  type McpResourceView,
} from './resources';

/** 服务装配 typed 错误（reason 机器可判；消息人读）。 */
export class McpServiceError extends Error {
  readonly reason: 'config-invalid' | 'unknown-server' | 'oauth-unconfigured' | 'connect-failed';
  constructor(reason: McpServiceError['reason'], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'McpServiceError';
    this.reason = reason;
  }
}

export interface McpProjectServiceOptions {
  projectPath: string;
  /**
   * 与 PiGatewayServicesOptions.actor **同一字面量**（authority 行 actor 在
   * 同一事务内字面比对；不一致 = 每次 leaf 准入 authority-refused）。
   * 宿主（MR-3 集成）装配时从同一来源传两个值——写进 integration-proposal。
   */
  actor: string;
  /** Durable 运行时接缝（openClosurePiDurableRuntime 返回物的 services/authority）。 */
  services: PiGatewayServices;
  authority: ClosurePiAuthority;
  /** OAuth 凭据存储根目录（生产：~/.orison/mcp）。 */
  credentialRootDir: string;
  /** shell 安全存储 codec（默认严格 Fail-Closed StrictSecretVault codec）。 */
  codec?: McpSecretCodec;
  /** 凭据 store 注入（默认 FileBackedCredentialStore；测试可换内存实现）。 */
  credentialStore?: McpCredentialStore;
  /** HTTP server 的 scoped 网络政策（缺省按 server URL origin + pinnedIssuer 推导）。 */
  networkPolicy?: McpNetworkPolicy;
  /** OAuth redirect URL（启用 oauth 的 HTTP server 必填；loopback 形态）。 */
  oauthRedirectUrl?: string;
  /** 宿主授权页挂点（真实浏览器由宿主开；测试注入捕获）。 */
  onOAuthRedirect?: (serverId: string, url: URL) => void | Promise<void>;
  /** callTool 局部超时/硬总上限（progress 不可重置后者）。 */
  callTimeoutMs?: number;
  callHardTotalMs?: number;
  /** connect/握手超时；shutdown 在途排空上限。 */
  connectTimeoutMs?: number;
  drainTimeoutMs?: number;
}

/** 连接成功时捕获的 stdio 直系子进程身份（E11：creation identity，非裸 PID）。 */
interface StdioChildIdentity {
  pid: number;
  creationIso: string;
  commandLine: string;
}

interface ServerState {
  config: MigratedServerConfig;
  owner: McpConnectionOwner;
  catalog: ExternalToolCatalog;
  /** per-connection wrapper（重连=新 owner 实例 → 新 caller；validator 缓存随连接作废）。 */
  caller: McpValidatedCaller | undefined;
  oauth: HostOAuthProvider | undefined;
  stdioIdentity: StdioChildIdentity | undefined;
  /** catalog 当前生效条目（manifest/权限/extension 的输入）。 */
  entries: readonly CatalogToolEntry[];
}

/** 单 server 连接 + 发现 + 登记的结果（extension 交 MR-3 install）。 */
export interface McpConnectResult {
  status: McpOwnerStatus;
  extension: Extension;
  entries: readonly CatalogToolEntry[];
  /** 快照 diff（宿主日志/审计用）。 */
  diff: { added: number; updated: number; removed: number };
}

/**
 * 单项目 MCP 服务。生命周期：loadConfig（幂等重载）→ connectServer（每
 * server）→ ensureSessionAuthority（宿主开原生会话时）→ approveToolCall /
 * callTool → disconnectServer / close。
 *
 * config 重载语义：configRevision 变化/消失的已连接 server 立即从活跃映射摘除并同步
 * 失效（决定/凭据/manifest/权限联动撤销），同时立即调度异步 `scheduleRetiredStateTeardown`
 * 执行 `shutdownOwner` + stdio `sweepStdioTree`（纳入 `retiringCleanups` 由 `close()` 等待收口）。
 * 失效 owner 不复用——重连 = 新 state 新 owner 新 generation（brief：reconnect revoke obsolete catalog and approvals）。
 */
export class McpProjectService {
  private readonly servers = new Map<string, ServerState>();
  private readonly configs = new Map<string, MigratedServerConfig>();
  private readonly seededSessions = new Set<string>();
  /** 跟踪热重载摘除或并发 disconnect 中的旧 owner 回收任务，供 close() 等待完全收口。 */
  private readonly retiringCleanups = new Set<Promise<void>>();
  private readonly durable: McpDurableBindingDeps;
  private closed = false;

  constructor(private readonly options: McpProjectServiceOptions) {
    this.durable = { services: options.services, authority: options.authority };
  }

  get projectPath(): string {
    return this.options.projectPath;
  }

  // ── config ──

  /** 解析 + 迁移 `.orison/mcp.json`；typed 错误聚合全部问题（不半装配）。 */
  loadConfig(jsonText: string): { servers: MigratedServerConfig[] } {
    if (this.closed) throw new McpServiceError('config-invalid', '服务已关闭');
    const parsed = parseProjectMcpJson(jsonText);
    this.configs.clear();
    for (const server of parsed.servers) this.configs.set(server.serverId, server);
    // 配置消失/变更的 server：先同步摘出 map、失效 owner 并撤销权限/决定/凭据，
    // 再立即异步执行 shutdownOwner + sweepStdioTree（由 retiringCleanups 跟踪，close() 必等收口），
    // 绝不静默丢弃仍在运行的 stdio 子进程或 HTTP transport。
    for (const [serverId, state] of [...this.servers.entries()]) {
      const next = this.configs.get(serverId);
      if (next === undefined || next.configRevision !== state.config.configRevision) {
        const reason = `config-${next === undefined ? 'removed' : 'changed'}`;
        this.servers.delete(serverId);
        state.owner.invalidate(reason);
        this.revokeServerState(state, reason);
        this.scheduleRetiredStateTeardown(state, reason);
      }
    }
    return parsed;
  }

  listServers(): { serverId: string; configRevision: string; connected: boolean }[] {
    return [...this.configs.values()].map((c) => ({
      serverId: c.serverId,
      configRevision: c.configRevision,
      connected: this.servers.get(c.serverId)?.owner.status().state === 'connected',
    }));
  }

  // ── connect / discovery ──

  /** 连接 + 发现 + catalog/manifest 登记；返回待 MR-3 install 的 Extension。 */
  async connectServer(serverId: string): Promise<McpConnectResult> {
    if (this.closed) throw new McpServiceError('connect-failed', '服务已关闭');
    const config = this.configs.get(serverId);
    if (config === undefined)
      throw new McpServiceError('unknown-server', `未知 serverId：${serverId}（先 loadConfig）`);

    let state = this.servers.get(serverId);
    if (state === undefined || state.config.configRevision !== config.configRevision) {
      state = this.createServerState(config);
      this.servers.set(serverId, state);
    }
    let status: McpOwnerStatus;
    try {
      status = await state.owner.connect({
        connectTimeoutMs: this.options.connectTimeoutMs ?? 20_000,
      });
    } catch (error) {
      // SDK/owner 失败统一收敛为 McpServiceError（UnauthorizedError/握手超时等
      // 原始错误不外泄给调用方——typed 失败面是服务合同）。
      if (error instanceof McpServiceError) throw error;
      throw new McpServiceError(
        'connect-failed',
        `连接失败（${serverId}）：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (status.state !== 'connected') {
      throw new McpServiceError('connect-failed', `连接未完成（state=${status.state}）`);
    }

    // ── stdio 直系身份捕获（连接刚建立；E11 creation identity）──
    if (
      config.transport.kind === 'stdio' &&
      status.childPid !== undefined &&
      state.stdioIdentity === undefined
    ) {
      const identity = await getProcessIdentity(status.childPid);
      if (identity !== undefined) {
        state.stdioIdentity = {
          pid: identity.pid,
          creationIso: identity.creationIso,
          commandLine: identity.commandLine ?? '',
        };
      }
    }

    // ── discovery（owner guard 下；分页上限由 client 的 listMaxPages 持有）──
    const { connectionGeneration, client } = state.owner.beginDispatch();
    let tools: Tool[];
    try {
      const listed = await client.listTools();
      tools = listed.tools ?? [];
    } catch (error) {
      throw new McpServiceError(
        'connect-failed',
        `discovery 失败（${serverId} tools/list）：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      state.owner.endDispatch();
    }
    const snapshot = state.catalog.beginSnapshot(connectionGeneration);
    snapshot.addPage(tools); // duplicate/limit/schema 违规 → typed 拒（E04 纪律）
    const diff = state.catalog.applySnapshot(snapshot, state.owner.currentGeneration);

    // ── Durable 面：manifest 登记 + session 权限行重播 + extension 产出 ──
    const entries = state.catalog.list();
    registerMcpToolManifests(this.options.authority, entries);
    state.entries = entries;
    state.caller = new McpValidatedCaller(client);
    this.reseedSessionAuthorities();
    const capturedState = state;
    const extension = buildMcpToolExtension({
      deps: this.durable,
      serverId,
      entries,
      executeTool: ({ entry, args }) => this.dispatchCall(capturedState, entry, args),
    });
    return {
      status,
      extension,
      entries,
      diff: {
        added: diff.added.length,
        updated: diff.updated.length,
        removed: diff.removed.length,
      },
    };
  }

  private createServerState(config: MigratedServerConfig): ServerState {
    const key: McpOwnerKey = {
      projectPath: this.options.projectPath,
      trustScope: 'project',
      serverId: config.serverId,
      configRevision: config.configRevision,
    };
    if (config.transport.kind === 'stdio') {
      const stdio = config.transport as McpStdioConfig;
      return {
        config,
        owner: new McpConnectionOwner(key, () => createStdioConnection(stdio, {})),
        catalog: new ExternalToolCatalog(config.serverId),
        caller: undefined,
        oauth: undefined,
        stdioIdentity: undefined,
        entries: [],
      };
    }
    const httpConfig = config.transport as McpHttpConfig;
    const policy = this.options.networkPolicy ?? defaultHttpPolicy(httpConfig);
    const fetch = createScopedMcpFetch(policy);
    let oauth: HostOAuthProvider | undefined;
    if (httpConfig.auth?.mode === 'oauth') {
      if (this.options.oauthRedirectUrl === undefined) {
        throw new McpServiceError(
          'oauth-unconfigured',
          `server ${config.serverId} 启用 OAuth 但未配置 oauthRedirectUrl（loopback 回调）`,
        );
      }
      oauth = new HostOAuthProvider({
        store: this.credentialStore(),
        redirectUrl: this.options.oauthRedirectUrl,
        clientMetadata: {
          client_name: 'Orison Closure (MR-2 MCP binding)',
          redirect_uris: [this.options.oauthRedirectUrl],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none', // PKCE 公共客户端
        },
        keyScope: {
          projectPath: this.options.projectPath,
          serverId: config.serverId,
          configRevision: config.configRevision,
        },
        onRedirect: (url) =>
          this.options.onOAuthRedirect
            ? this.options.onOAuthRedirect(config.serverId, url)
            : Promise.resolve(),
      });
    }
    const authProvider = oauth;
    return {
      config,
      owner: new McpConnectionOwner(key, async () =>
        createHttpConnection(httpConfig, { fetch, ...(authProvider ? { authProvider } : {}) }),
      ),
      catalog: new ExternalToolCatalog(config.serverId),
      caller: undefined,
      oauth,
      stdioIdentity: undefined,
      entries: [],
    };
  }

  private credentialStore(): McpCredentialStore {
    return (
      this.options.credentialStore ??
      new FileBackedCredentialStore({
        rootDir: this.options.credentialRootDir,
        codec: this.options.codec ?? createStrictMcpSecretCodec(),
      })
    );
  }

  /** owner-guarded 派发（durableBinding.call 回调；guard 拒绝 = pre-send-reject）。 */
  private async dispatchCall(
    state: ServerState,
    entry: CatalogToolEntry,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallOutcome> {
    if (state.caller === undefined) {
      return {
        kind: 'pre-send-reject',
        cause: 'admission',
        detail: '连接未完成（catalog 已就绪但 caller 未装配）',
        dispatched: false,
      };
    }
    let guard: { connectionGeneration: number; client: Client };
    try {
      guard = state.owner.beginDispatch();
    } catch (error) {
      if (error instanceof McpOwnerError) {
        // send 前拒绝：guard 在任何字节发出前 throw（零派发事实）。
        return {
          kind: 'pre-send-reject',
          cause: 'admission',
          detail: `owner guard：${error.reason}（${error.message}）`,
          dispatched: false,
        };
      }
      throw error;
    }
    try {
      const admission: McpCallAdmissionContext = {
        connectionGeneration: guard.connectionGeneration,
        configRevision: state.config.configRevision,
        catalogRevision: entry.catalogRevision,
        projectPath: this.options.projectPath,
        serverId: state.config.serverId,
      };
      const options: McpCallOptions = {
        timeoutMs: this.options.callTimeoutMs ?? 60_000,
        hardTotalMs: this.options.callHardTotalMs ?? 300_000,
        ...(signal ? { signal } : {}),
      };
      return await state.caller.callTool(entry, admission, args, options);
    } finally {
      state.owner.endDispatch();
    }
  }

  // ── Durable 面：session authority / approval ──

  /**
   * 宿主开（原生）会话时调用：播撒 session-scope 权限行（`tool:<hostId>` 集 =
   * 当前全部已连接 server 的 catalog 条目）。beginLeafOccurrence 固定 scope
   * 'session'；行缺失/权限缺失 = authority fail closed。catalog 任何变化后
   * 自动重播（权限收紧；basis epoch 递增使旧决定失效 → 需重新确认）。
   */
  ensureSessionAuthority(sessionId: string): void {
    this.seededSessions.add(sessionId);
    this.reseedOne(sessionId);
  }

  private reseedSessionAuthorities(): void {
    for (const sessionId of this.seededSessions) this.reseedOne(sessionId);
  }

  private reseedOne(sessionId: string): void {
    const permissions: string[] = [];
    for (const state of this.servers.values()) {
      if (state.owner.status().state !== 'connected') continue;
      for (const entry of state.entries) permissions.push(`tool:${entry.hostId}`);
    }
    this.options.authority.setAuthority({
      scope: 'session',
      scopeId: sessionId,
      actor: this.options.actor,
      projectPath: this.options.projectPath,
      permissions,
    });
  }

  /** 宿主确认 → 签发（UI 决定点在宿主；这里只锚定 catalog 当前 revision）。 */
  approveToolCall(input: {
    sessionId: string;
    hostId: string;
    params: Record<string, unknown>;
    expiresAtMs?: number;
  }): { decisionId: string; payloadHash: string } {
    return recordMcpApproval(this.options.authority, {
      sessionId: input.sessionId,
      actor: this.options.actor,
      hostId: input.hostId,
      params: input.params,
      ...(input.expiresAtMs !== undefined ? { expiresAtMs: input.expiresAtMs } : {}),
    });
  }

  /** 会话结束/取消：撤销该会话全部 MCP 决定 + 取消 session 权威行。 */
  cancelSession(sessionId: string): void {
    for (const state of this.servers.values()) {
      for (const entry of state.entries)
        revokeMcpApproval(this.options.authority, sessionId, entry.hostId);
    }
    cancelMcpSessionAuthority(this.options.authority, sessionId);
    this.seededSessions.delete(sessionId);
  }

  // ── callTool（产品/extension 共用入口）──

  async callTool(input: {
    sessionId: string;
    occurrenceKey: string;
    hostId: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<McpBoundOutcome> {
    const entry = this.resolveEntry(input.hostId);
    const state = this.stateForHostId(entry.hostId);
    return executeMcpToolCall(this.durable, {
      sessionId: input.sessionId,
      occurrenceKey: input.occurrenceKey,
      entry,
      args: input.args,
      call: () => this.dispatchCall(state, entry, input.args, input.signal),
    });
  }

  private resolveEntry(hostId: string): CatalogToolEntry {
    // hostId 形如 mcp:<serverId>:<safeName>。
    const parts = hostId.split(':');
    if (parts.length < 3 || parts[0] !== 'mcp') {
      throw new McpCatalogError('unknown-tool', `hostId 形状无效：${hostId}`);
    }
    const state = this.servers.get(parts[1]);
    if (state === undefined) throw new McpCatalogError('unknown-tool', `未知 server：${parts[1]}`);
    return state.catalog.resolveByHostId(hostId);
  }

  private stateForHostId(hostId: string): ServerState {
    const serverId = hostId.split(':')[1];
    const state = this.servers.get(serverId);
    if (state === undefined) throw new McpCatalogError('unknown-tool', `未知 server：${serverId}`);
    return state;
  }

  // ── resources / prompts（owner guard 下的只读发现动词）──

  /** listResources：raw 逐页留存 + 投影条目（owner dispatch guard 内执行）。 */
  async listResources(
    serverId: string,
    limits?: McpListLimits,
  ): Promise<{
    entries: readonly McpResourceEntry[];
    rawPages: readonly unknown[];
    origin: McpResourceOrigin;
  }> {
    const state = this.connectedState(serverId);
    const { connectionGeneration, client } = state.owner.beginDispatch();
    try {
      const origin = this.resourceOrigin(state, connectionGeneration);
      return await listMcpResources(client, origin, limits);
    } finally {
      state.owner.endDispatch();
    }
  }

  /** listPrompts：raw 逐页留存 + 投影条目。 */
  async listPrompts(
    serverId: string,
    limits?: McpListLimits,
  ): Promise<{ entries: readonly McpPromptEntry[]; rawPages: readonly unknown[] }> {
    const state = this.connectedState(serverId);
    const { client } = state.owner.beginDispatch();
    try {
      return await listMcpPrompts(client, limits);
    } finally {
      state.owner.endDispatch();
    }
  }

  /** readResource：raw 封套留存 → 有上限 text 投影（blob 只记长度）。 */
  async readResource(
    serverId: string,
    uri: string,
    limits?: McpListLimits,
  ): Promise<{ envelope: McpResourceReadEnvelope; view: McpResourceView }> {
    const state = this.connectedState(serverId);
    const { connectionGeneration, client } = state.owner.beginDispatch();
    try {
      return await readMcpResource(
        client,
        this.resourceOrigin(state, connectionGeneration),
        uri,
        limits,
      );
    } finally {
      state.owner.endDispatch();
    }
  }

  /** getPrompt：raw 封套留存 → 有上限 text 投影（非 text 块只计数）。 */
  async getPrompt(
    serverId: string,
    name: string,
    args: Record<string, string> = {},
    limits?: McpListLimits,
  ): Promise<{ envelope: McpPromptGetEnvelope; view: McpPromptView }> {
    const state = this.connectedState(serverId);
    const { client } = state.owner.beginDispatch();
    try {
      return await getMcpPrompt(
        client,
        this.resourceOrigin(state, state.owner.currentGeneration),
        name,
        args,
        limits,
      );
    } finally {
      state.owner.endDispatch();
    }
  }

  private resourceOrigin(state: ServerState, connectionGeneration: number): McpResourceOrigin {
    return {
      namespace: 'mcp-resource',
      projectPath: this.options.projectPath,
      serverId: state.config.serverId,
      connectionGeneration,
      revisions: { config: state.config.configRevision },
      receivedAt: Date.now(),
    };
  }

  private connectedState(serverId: string): ServerState {
    const state = this.servers.get(serverId);
    if (state === undefined)
      throw new McpServiceError('unknown-server', `未知 serverId：${serverId}`);
    if (state.owner.status().state !== 'connected') {
      throw new McpServiceError('connect-failed', `server ${serverId} 未连接（先 connectServer）`);
    }
    return state;
  }

  // ── disconnect / remove / close ──

  /** 单 server 撤销：批准/manifest 权限/凭据/owner/stdio 进程树联动。 */
  async disconnectServer(serverId: string, reason = 'explicit'): Promise<void> {
    const state = this.servers.get(serverId);
    if (state === undefined) return;
    this.servers.delete(serverId);
    state.owner.invalidate(reason);
    this.revokeServerState(state, reason);
    const cleanup = (async () => {
      await this.shutdownOwner(state);
      if (state.config.transport.kind === 'stdio') {
        await this.sweepStdioTree(state, reason);
      }
    })();
    this.trackRetiringCleanup(cleanup);
    await cleanup;
  }

  /** 项目关闭：全部 server 撤销 + 全部 session 取消 + 等待热重载/并发卸载中的旧 owner 收口。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const errors: unknown[] = [];
    for (const sessionId of [...this.seededSessions]) {
      try {
        this.cancelSession(sessionId);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const [serverId, state] of [...this.servers.entries()]) {
      const failureCount = errors.length;
      try {
        this.revokeServerState(state, 'project-close');
      } catch (error) {
        errors.push(error);
      }
      try {
        // Unlike the disconnect helper, close must retain every shutdown failure.
        await state.owner.shutdown({ drainTimeoutMs: this.options.drainTimeoutMs ?? 10_000 });
      } catch (error) {
        errors.push(error);
      }
      if (state.config.transport.kind === 'stdio') {
        try {
          const result = await this.sweepStdioTree(state, 'project-close');
          if (!result.swept)
            throw new Error(`MCP stdio close unverified (${serverId}): ${result.detail}`);
        } catch (error) {
          errors.push(error);
        }
      }
      // Failed revocation or unproved resource cleanup remains tracked, even
      // though this service is closed and cannot admit a new connection.
      if (errors.length === failureCount) this.servers.delete(serverId);
    }
    if (this.retiringCleanups.size > 0) {
      await Promise.allSettled([...this.retiringCleanups]);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'MCP project close failed');
  }

  private trackRetiringCleanup(task: Promise<void>): void {
    this.retiringCleanups.add(task);
    void task.then(
      () => {
        this.retiringCleanups.delete(task);
      },
      () => {
        this.retiringCleanups.delete(task);
      },
    );
  }

  private scheduleRetiredStateTeardown(state: ServerState, reason: string): void {
    const task = (async () => {
      await this.shutdownOwner(state);
      if (state.config.transport.kind === 'stdio') {
        try {
          await this.sweepStdioTree(state, reason);
        } catch {
          // Best-effort process tree sweep during config hot-reload.
        }
      }
    })();
    this.trackRetiringCleanup(task);
  }

  /** catalog/权限/决定/凭据失效（不碰 transport；transport 回收归 shutdown）。 */
  private revokeServerState(state: ServerState, reason: string): void {
    const removed = state.catalog.unregisterAll();
    state.entries = [];
    state.caller = undefined; // 旧连接的 wrapper 不再可用（guard 也会拒）
    for (const sessionId of this.seededSessions) {
      for (const hostId of removed.removed)
        revokeMcpApproval(this.options.authority, sessionId, hostId);
    }
    this.reseedSessionAuthorities(); // 权限收紧：被移除工具的 `tool:` 权限即刻消失
    if (state.oauth) void state.oauth.invalidateCredentials('all').catch(() => undefined);
    void reason;
  }

  private async shutdownOwner(state: ServerState): Promise<void> {
    try {
      await state.owner.shutdown({ drainTimeoutMs: this.options.drainTimeoutMs ?? 10_000 });
    } catch {
      // drain-timeout：transport 已关；在途派发的 unknown 结算已由 durable 层落账。
    }
  }

  /**
   * stdio 整树复查（E11）：SDK close 只收割直系（stdin.end→SIGTERM→SIGKILL，
   * 无树语义）。两层回收，纪律统一为「owner + creation identity + actual whole
   * tree，绝不裸 PID kill」：
   * 1. 直系仍存活 → 以连接时捕获的 creation identity（creationIso + 实际
   *    commandLine）匹配才整树回收（taskkill /T；marker = 声明 processMarker
   *    ?? 直系完整 commandLine）。
   * 2. 直系已被收走但配置声明了 processMarker → 按 marker 扫描孤儿后代
   *    （detached 孙进程在直系死亡后脱离父链，树遍历不可达；marker 纪律是
   *    其 owner 判定面，killProcessTree 自带根/后代 marker 复查）。未声明
   *    marker = 保守不扫（宁可泄漏由操作员处置，不误杀无关进程）。
   */
  private async sweepStdioTree(
    state: ServerState,
    reason: string,
  ): Promise<{ swept: boolean; detail: string }> {
    const identity = state.stdioIdentity;
    if (identity === undefined) return { swept: false, detail: '无连接期身份捕获（从未连接成功）' };
    const declaredMarker =
      state.config.transport.kind === 'stdio' ? state.config.transport.processMarker : undefined;
    const parts: string[] = [];
    let sweptAll = true;

    const alive = await isPidAliveWithIdentity(identity.pid, {
      creationIso: identity.creationIso,
      commandLineMarker: identity.commandLine,
    });
    if (alive.alive) {
      // 仍然存活且身份匹配（SDK close 未能收割）→ 整树回收；marker 纪律对不
      // 匹配后代保守拒绝（结果如实上报，不绕过）。
      const result = await killProcessTree(identity.pid, declaredMarker ?? identity.commandLine);
      parts.push(
        result.refused !== undefined
          ? `保守拒绝：${result.refused.reason}（offending=${result.refused.offending.map((o) => o.pid).join(',')}）`
          : `直系整树 targeted=${result.targeted.join(',')} stillAlive=${result.stillAlive.join(',')}`,
      );
      if (result.refused !== undefined || result.stillAlive.length > 0) sweptAll = false;
    } else {
      parts.push(`直系已退出（${alive.reason ?? 'not-found'}）`);
      // 直系已被 SDK close 收走：声明 marker 的配置按 marker 扫描孤儿后代。
      if (declaredMarker !== undefined) {
        const snapshot = await snapshotProcesses();
        const orphans = snapshot.filter(
          (p) =>
            p.pid !== process.pid &&
            p.pid !== identity.pid &&
            (p.commandLine ?? '').indexOf(declaredMarker) !== -1,
        );
        if (orphans.length === 0) parts.push('marker 扫描无孤儿');
        for (const orphan of orphans) {
          const result = await killProcessTree(orphan.pid, declaredMarker);
          parts.push(
            result.refused !== undefined
              ? `孤儿 ${orphan.pid} 保守拒绝：${result.refused.reason}`
              : `孤儿 ${orphan.pid} 整树 targeted=${result.targeted.join(',')} stillAlive=${result.stillAlive.join(',')}`,
          );
          if (result.refused !== undefined || result.stillAlive.length > 0) sweptAll = false;
        }
      }
    }
    void reason;
    return { swept: sweptAll, detail: parts.join(' | ') };
  }

  // ── 状态/诊断 ──

  serverStatus(serverId: string): McpOwnerStatus | undefined {
    return this.servers.get(serverId)?.owner.status();
  }

  listEntries(serverId: string): readonly CatalogToolEntry[] {
    return this.servers.get(serverId)?.entries ?? [];
  }

  async oauthDiagnostics(serverId: string) {
    const oauth = this.servers.get(serverId)?.oauth;
    return oauth ? oauth.redactForDiagnostics() : undefined;
  }
}

/** HTTP 网络政策缺省推导：server origin + pinnedIssuer origin（RFC8414 AS 形态）。 */
function defaultHttpPolicy(httpConfig: McpHttpConfig): McpNetworkPolicy {
  const origin = new URL(httpConfig.url).origin;
  const issuerOrigins =
    httpConfig.auth?.mode === 'oauth' && httpConfig.auth.pinnedIssuer !== undefined
      ? [new URL(httpConfig.auth.pinnedIssuer).origin]
      : [];
  return {
    allowedOrigins: [origin, ...issuerOrigins],
    maxRedirectHops: DEFAULT_MCP_NETWORK_POLICY.maxRedirectHops,
    maxBodyBytes: DEFAULT_MCP_NETWORK_POLICY.maxBodyBytes,
    requestTimeoutMs: DEFAULT_MCP_NETWORK_POLICY.requestTimeoutMs,
  };
}
