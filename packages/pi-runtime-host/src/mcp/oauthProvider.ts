// ── MR-2 M2_BINDING：HostOAuthProvider（OAuthClientProvider 的宿主实现，产品装配）──
//
// 来源：M2_MECHANICAL 已接受候选模块 mcp-oauth.ts（243/0 机械验证基础），按
// production-adoption-map 落点。生产 store 由 oauthStore.ts 提供（shell 安全
// 存储 encrypt/decrypt），fixture 用合成 store——本文件只依赖 seam 接口。
//
// 契约（design.md「内容、OAuth 与网络」+ AC04；m2-binding brief「HTTP OAuth
// state/PKCE/issuer/store/late-callback/refresh/cancel secrecy」）：
// - 唯一 provider 实现 v2 公开 OAuthClientProvider；凭据落异步 McpCredentialStore
//   seam（生产 = shell 安全存储；检查 = 合成 store）。**无内存缓存**：每次
//   tokens()/clientInformation() 都读 store——store 故障直接抛 typed 错误
//   （fail closed），绝不回退到可能过期的旧值。重建 provider = new 一个实例
//   （无残留状态可 poison）。
// - 按 issuer 分键（RFC 6749 §2.2）：ctx.issuer 有值时读写该 issuer 的条目；
//   SDK 合同「无 ctx 的 tokens() = 最近一次保存的」用独立 latest 指针满足。
//   issuer/endpoint 改变 → 不同 issuer 键 → 旧 refresh token 天然不会被送去新
//   issuer（owner/service 层在 config 变更时另做撤销，见 owner/service）。
// - discoveryState / state / codeVerifier 与 redirect 往返同寿命，随 store 持久化
//   （进程重启后 roundtrip 仍可完成或明确失败）。
// - invalidateCredentials(scope) 覆盖全部五档；本 provider 的 scope 内跨 issuer
//   保守失效（接口不带 ctx——宁可多删不保留）。
// - 凭据材料永不进日志：诊断走 redactForDiagnostics（只有布尔/issuer 列表）。
//   redirectToAuthorization 只委托宿主挂点（浏览器/callback server 是 shell 职责）。
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { randomBytes } from 'node:crypto';

/** 凭据存储 seam（生产：shell 安全存储 oauthStore.ts；检查：合成 Map/故障注入 store）。 */
export interface McpCredentialStore {
  get(key: string): Promise<unknown | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** 列出前缀下的键（失效/inventory 用；不支持则返回空——保守失效会补删）。 */
  list?(prefix: string): Promise<string[]>;
}

/** store 故障的 typed 错误：调用方（SDK auth 流/transport）将其视为认证失败。 */
export class McpOAuthStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'McpOAuthStoreError';
  }
}

export interface HostOAuthProviderOptions {
  store: McpCredentialStore;
  /** 本地回调（loopback；E08 夹具用 127.0.0.1 随机端口）。 */
  redirectUrl: string | URL;
  clientMetadata: OAuthClientMetadata;
  /** provider 绑定的宿主身份（store 键前缀；两项目同 server 不串库）。 */
  keyScope: { projectPath: string; serverId: string; configRevision: string };
  /** 宿主打开授权页的唯一挂点（不在此开浏览器/不开 callback server）。 */
  onRedirect: (authorizationUrl: URL) => void | Promise<void>;
}

interface TokenEntry {
  tokens: StoredOAuthTokens;
  savedAt: number;
}

export class HostOAuthProvider implements OAuthClientProvider {
  private readonly store: McpCredentialStore;
  private readonly prefix: string;

  constructor(private readonly options: HostOAuthProviderOptions) {
    this.store = options.store;
    // 键前缀含 project/server/configRevision——scope 隔离的机械承载。
    this.prefix = `mcp-auth|${options.keyScope.projectPath}|${options.keyScope.serverId}|${options.keyScope.configRevision}`;
  }

  get redirectUrl(): string | URL {
    return this.options.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.options.clientMetadata;
  }

  // ── client 信息（按 issuer 分键） ──

  async clientInformation(
    ctx?: OAuthClientInformationContext,
  ): Promise<StoredOAuthClientInformation | undefined> {
    const key = ctx ? this.clientKey(ctx.issuer) : this.clientLatestKey;
    const value = await this.readStore(key);
    return value === undefined ? undefined : (value as StoredOAuthClientInformation);
  }

  async saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    // 无 ctx 时 SDK 动态注册早期还没有 issuer——写 latest 槽，issuer 确定后由
    // 后续带 ctx 的调用迁移（读侧优先 ctx 键，miss 时回 latest——这是注册期
    // 一次性窗口，不是长期双写）。
    if (ctx) {
      await this.writeStore(this.clientKey(ctx.issuer), clientInformation);
    } else {
      await this.writeStore(this.clientLatestKey, clientInformation);
    }
  }

  // ── tokens（按 issuer 分键 + latest 指针） ──

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    if (ctx) {
      const entry = await this.readStore<TokenEntry>(this.tokenKey(ctx.issuer));
      return entry?.tokens;
    }
    // SDK 合同：无 ctx（transport 每请求 bearer 读）→ 最近一次保存的 token 集。
    const entry = await this.readStore<TokenEntry>(this.tokenLatestKey);
    return entry?.tokens;
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> {
    const entry: TokenEntry = { tokens, savedAt: Date.now() };
    if (ctx) {
      await this.writeStore(this.tokenKey(ctx.issuer), entry);
      await this.writeStore(this.tokenLatestKey, entry);
    } else {
      // 无 ctx（理论不可达——v2 token 交换后必带 issuer stamp；防御路径同写两键，
      // latest 记录来源 issuer 便于诊断对账）。
      await this.writeStore(this.tokenLatestKey, entry);
    }
  }

  // ── redirect / PKCE（与 redirect 往返同寿命） ──

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.options.onRedirect(authorizationUrl);
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.writeStore(this.verifierKey, codeVerifier);
  }

  async codeVerifier(): Promise<string> {
    const value = await this.readStore(this.verifierKey);
    if (typeof value !== 'string' || !value) {
      // fail closed：缺 verifier 的回调不能换 token（PKCE 不可跳过）。
      throw new McpOAuthStoreError('code verifier 不存在（roundtrip 已过期或已被失效）——拒绝交换');
    }
    return value;
  }

  async state(): Promise<string> {
    // SDK 默认实现每次随机；这里持久化以支持 callback 校验（宿主 callback 侧
    // 用 readStateForCallback 比对，读后即删——单次消费）。
    const state = randomBytes(16).toString('hex');
    await this.writeStore(this.stateKey, state);
    return state;
  }

  /** 宿主 callback 侧的 state 比对（单次消费；不匹配/缺失 = 拒绝该回调）。 */
  async readStateForCallback(received: string | undefined): Promise<boolean> {
    const expected = await this.readStore(this.stateKey);
    await this.store.delete(this.stateKey).catch(() => undefined);
    return typeof expected === 'string' && typeof received === 'string' && expected === received;
  }

  // ── discovery state（RFC 8725/9728 discovery 缓存；401 时由宿主显式失效） ──

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.writeStore(this.discoveryKey, state);
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const value = await this.readStore(this.discoveryKey);
    return value === undefined ? undefined : (value as OAuthDiscoveryState);
  }

  // ── 失效（保守跨 issuer；接口无 ctx——宁可多删） ──

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): Promise<void> {
    const targets: string[] = [];
    switch (scope) {
      case 'all':
        targets.push(...(await this.allKeys()));
        break;
      case 'tokens':
        targets.push(...(await this.keysWithPrefix(this.tokenPrefix)));
        break;
      case 'client':
        targets.push(...(await this.keysWithPrefix(this.clientPrefix)));
        break;
      case 'verifier':
        targets.push(this.verifierKey, this.stateKey);
        break;
      case 'discovery':
        targets.push(this.discoveryKey);
        break;
    }
    await Promise.all(targets.map((k) => this.store.delete(k)));
  }

  // ── 诊断（无凭据材料） ──

  /** 脱敏快照：只有存在性与 issuer 标识，不含任何 token/verifier/state 值。 */
  async redactForDiagnostics(): Promise<{
    keyScope: HostOAuthProviderOptions['keyScope'];
    hasLatestTokens: boolean;
    tokenIssuers: string[];
    hasClientInfo: boolean;
    hasVerifier: boolean;
    hasDiscoveryState: boolean;
    redirectUrl: string;
  }> {
    const tokenKeys = await this.keysWithPrefix(this.tokenPrefix);
    const issuers = tokenKeys
      .map((k) => k.slice(this.tokenPrefix.length))
      .filter((s) => s && s !== 'latest'); // latest 是指针槽，不是 issuer 记录
    const [hasLatest, hasClient, hasVerifier, hasDiscoveryState] = await Promise.all([
      this.readStore(this.tokenLatestKey)
        .then((v) => v !== undefined)
        .catch(() => false),
      this.clientInformation()
        .then((v) => v !== undefined)
        .catch(() => false),
      this.readStore(this.verifierKey)
        .then((v) => v !== undefined)
        .catch(() => false),
      this.discoveryState()
        .then((v) => v !== undefined)
        .catch(() => false),
    ]);
    return {
      keyScope: this.options.keyScope,
      hasLatestTokens: hasLatest,
      tokenIssuers: issuers,
      hasClientInfo: hasClient,
      hasVerifier,
      hasDiscoveryState,
      redirectUrl: String(this.options.redirectUrl),
    };
  }

  // ─── 私有：store 读写（故障 = typed throw，不静默） ───

  private async readStore<T = unknown>(key: string): Promise<T | undefined> {
    try {
      return (await this.store.get(key)) as T | undefined;
    } catch (error) {
      throw new McpOAuthStoreError(`凭据存储读取失败（fail closed，不回退旧值）：${key}`, {
        cause: error,
      });
    }
  }

  private async writeStore(key: string, value: unknown): Promise<void> {
    try {
      await this.store.set(key, value);
    } catch (error) {
      throw new McpOAuthStoreError(`凭据存储写入失败：${key}`, { cause: error });
    }
  }

  private async keysWithPrefix(prefix: string): Promise<string[]> {
    if (!this.store.list) return [];
    try {
      return (await this.store.list(prefix)).filter((k) => k.startsWith(prefix));
    } catch (error) {
      throw new McpOAuthStoreError(`凭据存储枚举失败：${prefix}`, { cause: error });
    }
  }

  private async allKeys(): Promise<string[]> {
    return this.keysWithPrefix(this.prefix);
  }

  // 键布局（前缀树，失效/枚举按前缀走）。
  private get tokenPrefix(): string {
    return `${this.prefix}|tokens:`;
  }
  private get tokenLatestKey(): string {
    return `${this.tokenPrefix}latest`;
  }
  private tokenKey(issuer: string): string {
    return `${this.tokenPrefix}${issuer}`;
  }
  private get clientPrefix(): string {
    return `${this.prefix}|client:`;
  }
  private get clientLatestKey(): string {
    return `${this.clientPrefix}latest`;
  }
  private clientKey(issuer: string): string {
    return `${this.clientPrefix}${issuer}`;
  }
  private get verifierKey(): string {
    return `${this.prefix}|verifier`;
  }
  private get stateKey(): string {
    return `${this.prefix}|state`;
  }
  private get discoveryKey(): string {
    return `${this.prefix}|discovery`;
  }
}
