// ── MR-2 M2_BINDING：MCP 服务器配置 schema + 旧格式迁移（产品装配）──
//
// 来源：M2_MECHANICAL 已接受候选模块 mcp-config.ts（.trellis/.runtime/
// mr2-mechanical-20261003/modules，243/0 机械验证基础），按 production-adoption-map
// 落点到生产。替换旧 apps/desktop/agent/src/mcp/config.ts（无校验、静默空返回）
// 的解析/迁移层；本模块纯函数、不读文件（FS 读取由 shell 装配注入）。
//
// 契约（design.md「唯一责任与流程」）：
// - 旧 .orison/mcp.json 的 command/args/env/url 可读：command → stdio 显式
//   mode:'legacy'（现代 stdio auto/pin 在 E11/真实 app 验证前策略性关闭），
//   url → http 显式 mode:'auto'（有界 probe + 安全 legacy fallback）。
// - command 与 HTTP 字段互斥；两者同设/全无 = 明确失败，不静默 empty。
// - stdio env 是显式 allowlist（值以 `()` 开头的 shell 函数形态拒绝，对齐
//   SDK getDefaultEnvironment 纪律）；不把整 process.env 交给第三方 server。
// - 新格式（transport/auth/mode 显式）经同一 schema 校验；stdio 的
//   protocolMode 只接受 'legacy'——试图配 auto/pin 会明确报错（这是当前
//   策略关闭，不是 schema 能力缺失）。
// - 所有校验错误累计后一次性抛出（typed），带 server 名与字段路径。
import { randomUUID } from 'node:crypto';

/** 配置层错误：聚合单个 server 的全部校验问题。 */
export class McpConfigError extends Error {
  readonly serverId: string;
  readonly problems: readonly string[];

  constructor(serverId: string, problems: readonly string[]) {
    super(`MCP server "${serverId}" 配置无效：${problems.join('；')}`);
    this.name = 'McpConfigError';
    this.serverId = serverId;
    this.problems = problems;
  }
}

/** 旧格式（legacy agent FS loader 的形状，无 schema 校验直接 JSON.parse）。 */
export interface LegacyMcpServerConfig {
  command?: unknown;
  args?: unknown;
  url?: unknown;
  env?: unknown;
  cwd?: unknown;
}

/** stdio 传输配置。protocolMode 固定 'legacy'（E11 未过前现代 stdio 关闭）。 */
export interface McpStdioConfig {
  kind: 'stdio';
  command: string;
  args: string[];
  /** 显式 env allowlist——只有这里的键会附加到 SDK 安全默认 env 之上。 */
  env: Record<string, string>;
  cwd?: string;
  /**
   * 声明式进程树 marker（E11 整树回收）：server 及其全部后代 commandline 中
   * 稳定携带的 token。SDK close 只收割直系；声明了 marker 时，disconnect 的
   * 整树复查才能（a）对仍存活的直系做 marker 纪律下的 taskkill /T 整树回收，
   * （b）直系已被收走后按 marker 扫描并回收孤儿 detached 后代。未声明 =
   * 保守不扫（宁可泄漏由操作员处置，不误杀无关进程）。要求 ≥8 字符：过短
   * marker 会子串误中无关 commandline。
   */
  processMarker?: string;
  protocolMode: 'legacy';
}

/** HTTP 传输配置。protocolMode 固定 'auto'（probe 超时/失败语义见 SDK 文档）。 */
export interface McpHttpConfig {
  kind: 'http';
  url: string;
  headers: Record<string, string>;
  protocolMode: 'auto';
  auth: McpAuthConfig;
}

export type McpAuthConfig =
  | { mode: 'none' }
  | {
      mode: 'oauth';
      /** 额外申请的 scope；资源 audience/issuer 由 discovery 决定，不在此硬编码。 */
      scopes?: string[];
      /**
       * 显式信任的 authorization server issuer（预注册场景）。
       * 变更 issuer = 撤销旧会话（owner 层执行），不迁移旧 refresh token。
       */
      pinnedIssuer?: string;
    };

export type McpTransportConfig = McpStdioConfig | McpHttpConfig;

export interface MigratedServerConfig {
  serverId: string;
  transport: McpTransportConfig;
  /** 配置身份（内容指纹）——owner 的 config revision / generation 失效判定用。 */
  configRevision: string;
  /** 迁移期非致命观察（写入宿主日志，不影响装配）。 */
  warnings: string[];
}

const PROTOCOL_VERSION_LEGACY = '2025-11-25';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function computeConfigRevision(transport: McpTransportConfig): string {
  // 内容指纹：同 server 的 transport 语义变化 → revision 变化 → owner 旧
  // generation 失效。用稳定键序 JSON 而非对象身份。
  const canonical = JSON.stringify(transport, (_k, v) =>
    isPlainObject(v)
      ? Object.keys(v)
          .sort()
          .reduce<Record<string, unknown>>((acc, key) => {
            acc[key] = v[key];
            return acc;
          }, {})
      : v,
  );
  return `crcfg-${canonical.length}-${hashString(canonical)}`;
}

function hashString(input: string): string {
  // FNV-1a：够用的内容指纹（非密码学用途——只做变更检测）。
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * 迁移单个旧格式 server 条目。抛 McpConfigError（聚合全部问题）；
 * 绝不返回“空 transport”来吞掉非法配置。
 */
export function migrateLegacyServer(
  serverId: string,
  raw: LegacyMcpServerConfig,
): MigratedServerConfig {
  const problems: string[] = [];
  const warnings: string[] = [];

  const command = typeof raw.command === 'string' ? raw.command.trim() : undefined;
  const url = typeof raw.url === 'string' ? raw.url.trim() : undefined;

  if (command && url) {
    problems.push('command（stdio）与 url（HTTP）互斥，不能同时配置');
  }
  if (!command && !url) {
    problems.push('缺少 command（stdio）或 url（HTTP）二者之一');
  }

  const args: string[] = [];
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== 'string')) {
      problems.push('args 必须是字符串数组');
    } else {
      args.push(...(raw.args as string[]));
    }
  }

  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isPlainObject(raw.env)) {
      problems.push('env 必须是 Record<string, string>');
    } else {
      for (const [key, value] of Object.entries(raw.env)) {
        if (typeof value !== 'string') {
          problems.push(`env.${key} 必须是字符串`);
          continue;
        }
        if (value.startsWith('()')) {
          // 对齐 SDK DEFAULT_INHERITED_ENV_VARS 纪律：函数形态 env 是注入面。
          problems.push(`env.${key} 的值以 "()" 开头（shell 函数形态），已拒绝`);
          continue;
        }
        env[key] = value;
      }
    }
  }

  let cwd: string | undefined;
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string' || !raw.cwd.trim()) {
      problems.push('cwd 必须是非空字符串');
    } else {
      cwd = raw.cwd;
      // 绝对路径要求：相对 cwd 会随宿主进程 cwd 漂移（legacy spawn 未固定 cwd）。
      if (!/^[a-zA-Z]:[\\/]/.test(cwd) && !cwd.startsWith('/') && !cwd.startsWith('\\\\')) {
        problems.push(`cwd 必须是绝对路径（收到 "${cwd}"）`);
      }
    }
  }

  let transport: McpTransportConfig;
  if (problems.length === 0 && command) {
    transport = {
      kind: 'stdio',
      command,
      args,
      env,
      ...(cwd ? { cwd } : {}),
      protocolMode: 'legacy',
    };
    warnings.push(
      `由旧格式迁移：stdio 固定 protocolMode=legacy（协商 ${PROTOCOL_VERSION_LEGACY}）；env 为显式 allowlist（${Object.keys(env).length} 项），不再继承完整 process.env`,
    );
  } else if (problems.length === 0 && url) {
    const urlProblems = validateHttpUrl(url);
    problems.push(...urlProblems);
    if (problems.length === 0) {
      transport = {
        kind: 'http',
        url,
        headers: {},
        protocolMode: 'auto',
        auth: { mode: 'none' },
      };
      warnings.push(
        '由旧格式迁移：HTTP 固定 protocolMode=auto（有界 server/discover probe，legacy 端点安全回落 initialize）',
      );
    } else {
      throw new McpConfigError(serverId, problems);
    }
  } else {
    throw new McpConfigError(serverId, problems);
  }

  return {
    serverId,
    transport,
    configRevision: computeConfigRevision(transport),
    warnings,
  };
}

function validateHttpUrl(url: string): string[] {
  const problems: string[] = [];
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [`url 无法解析：${url}`];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    problems.push(`url 协议必须是 http/https（收到 ${parsed.protocol}）`);
  }
  if (parsed.username || parsed.password) {
    problems.push('url 不允许内嵌 userinfo 凭据（用 auth 配置，不进 URL/日志）');
  }
  return problems;
}

/**
 * 解析项目 .orison/mcp.json 全文（新格式或旧格式皆可）。
 *
 * 新格式形状（与宿主设置 UI 对齐）：
 *   { "version": 2, "servers": { "<id>": { "transport": { "type": "stdio"|"http", ... }, "auth"?: {...} } } }
 *
 * 新旧混写（顶层 servers 内同时出现 command 与 transport）按单 server 聚合报错。
 * 顶层非对象 / servers 非对象 = 整体 McpConfigError（serverId 用 "<root>"）。
 */
export function parseProjectMcpJson(text: string): { servers: MigratedServerConfig[] } {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (error) {
    throw new McpConfigError('<root>', [
      `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  if (!isPlainObject(root)) {
    throw new McpConfigError('<root>', ['顶层必须是 JSON 对象']);
  }
  const serversRaw = root['servers'];
  if (!isPlainObject(serversRaw)) {
    throw new McpConfigError('<root>', [
      '缺少 servers 对象（旧格式也需要 { "servers": {...} } 包裹）',
    ]);
  }

  const version = root['version'];
  if (version !== undefined && version !== 1 && version !== 2) {
    throw new McpConfigError('<root>', [
      `不支持的 version：${String(version)}（支持 1=旧格式 / 2=显式 transport）`,
    ]);
  }

  const servers: MigratedServerConfig[] = [];
  for (const [serverId, entry] of Object.entries(serversRaw)) {
    if (!serverId.trim()) {
      throw new McpConfigError(serverId, ['server id 不能为空']);
    }
    if (!isPlainObject(entry)) {
      throw new McpConfigError(serverId, ['server 条目必须是对象']);
    }
    servers.push(parseServerEntry(serverId, entry));
  }
  return { servers };
}

function parseServerEntry(serverId: string, entry: Record<string, unknown>): MigratedServerConfig {
  const transportRaw = entry['transport'];
  if (transportRaw === undefined) {
    // 旧格式条目：走迁移路径（其内部校验负责 command/url 互斥等）。
    return migrateLegacyServer(serverId, entry as LegacyMcpServerConfig);
  }
  // 旧字段与新 transport 同现：拒绝（不是静默择一）。
  const legacyKeys = ['command', 'url'].filter((k) => entry[k] !== undefined);
  if (legacyKeys.length > 0) {
    throw new McpConfigError(serverId, [
      `新格式（transport）与旧字段（${legacyKeys.join('/')}）不能混写`,
    ]);
  }
  if (!isPlainObject(transportRaw)) {
    throw new McpConfigError(serverId, ['transport 必须是对象']);
  }
  const type = transportRaw['type'];
  if (type === 'stdio') return parseStdioTransport(serverId, transportRaw, entry);
  if (type === 'http') return parseHttpTransport(serverId, transportRaw, entry);
  throw new McpConfigError(serverId, [
    `transport.type 必须是 "stdio" 或 "http"（收到 ${JSON.stringify(type)}）`,
  ]);
}

function expectProtocolMode(
  serverId: string,
  raw: unknown,
  allowed: string,
  kind: string,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new McpConfigError(serverId, [`${kind}.protocolMode 必须是字符串`]);
  }
  if (raw !== allowed) {
    throw new McpConfigError(serverId, [
      `${kind}.protocolMode="${raw}" 不被当前策略接受（${kind} 只允许 "${allowed}"；现代 stdio auto/pin 在 E11 进程树验证通过前保持关闭）`,
    ]);
  }
  return raw;
}

function parseStdioTransport(
  serverId: string,
  t: Record<string, unknown>,
  _entry: Record<string, unknown>,
): MigratedServerConfig {
  const problems: string[] = [];
  const command = t['command'];
  if (typeof command !== 'string' || !command.trim()) {
    problems.push('transport.command 必须是非空字符串');
  }
  const args: string[] = [];
  if (t['args'] !== undefined) {
    if (!Array.isArray(t['args']) || t['args'].some((a) => typeof a !== 'string')) {
      problems.push('transport.args 必须是字符串数组');
    } else {
      args.push(...(t['args'] as string[]));
    }
  }
  const env: Record<string, string> = {};
  if (t['env'] !== undefined) {
    if (!isPlainObject(t['env'])) {
      problems.push('transport.env 必须是 Record<string, string>');
    } else {
      for (const [k, v] of Object.entries(t['env'])) {
        if (typeof v !== 'string') problems.push(`transport.env.${k} 必须是字符串`);
        else if (v.startsWith('()')) problems.push(`transport.env.${k} 值以 "()" 开头，已拒绝`);
        else env[k] = v;
      }
    }
  }
  let cwd: string | undefined;
  if (t['cwd'] !== undefined) {
    if (typeof t['cwd'] !== 'string' || !t['cwd'].trim())
      problems.push('transport.cwd 必须是非空字符串');
    else cwd = t['cwd'];
  }
  let processMarker: string | undefined;
  if (t['processMarker'] !== undefined) {
    if (typeof t['processMarker'] !== 'string' || t['processMarker'].trim().length < 8) {
      problems.push(
        'transport.processMarker 必须是 ≥8 字符的非空字符串（过短 marker 会子串误中无关进程 commandline）',
      );
    } else {
      processMarker = t['processMarker'].trim();
    }
  }
  expectProtocolMode(serverId, t['protocolMode'], 'legacy', 'stdio');
  if (problems.length > 0) throw new McpConfigError(serverId, problems);

  const transport: McpTransportConfig = {
    kind: 'stdio',
    command: command as string,
    args,
    env,
    ...(cwd ? { cwd } : {}),
    ...(processMarker ? { processMarker } : {}),
    protocolMode: 'legacy',
  };
  return { serverId, transport, configRevision: computeConfigRevision(transport), warnings: [] };
}

function parseHttpTransport(
  serverId: string,
  t: Record<string, unknown>,
  entry: Record<string, unknown>,
): MigratedServerConfig {
  const problems: string[] = [];
  const url = t['url'];
  if (typeof url !== 'string' || !url.trim()) {
    problems.push('transport.url 必须是非空字符串');
  } else {
    problems.push(...validateHttpUrl(url.trim()));
  }
  const headers: Record<string, string> = {};
  if (t['headers'] !== undefined) {
    if (!isPlainObject(t['headers']))
      problems.push('transport.headers 必须是 Record<string, string>');
    else {
      for (const [k, v] of Object.entries(t['headers'])) {
        if (typeof v !== 'string') problems.push(`transport.headers.${k} 必须是字符串`);
        else if (k.toLowerCase() === 'authorization')
          problems.push('transport.headers 不允许 Authorization（用 auth 配置，凭据不进配置文件）');
        else headers[k] = v;
      }
    }
  }
  expectProtocolMode(serverId, t['protocolMode'], 'auto', 'http');
  if (problems.length > 0) throw new McpConfigError(serverId, problems);

  let auth: McpAuthConfig = { mode: 'none' };
  const authRaw = entry['auth'] ?? t['auth'];
  if (isPlainObject(authRaw)) {
    const mode = authRaw['mode'];
    if (mode === 'oauth') {
      const scopesRaw = authRaw['scopes'];
      let scopes: string[] | undefined;
      if (scopesRaw !== undefined) {
        if (!Array.isArray(scopesRaw) || scopesRaw.some((s) => typeof s !== 'string')) {
          throw new McpConfigError(serverId, ['auth.scopes 必须是字符串数组']);
        }
        scopes = scopesRaw as string[];
      }
      const pinnedIssuer = authRaw['pinnedIssuer'];
      if (pinnedIssuer !== undefined && typeof pinnedIssuer !== 'string') {
        throw new McpConfigError(serverId, ['auth.pinnedIssuer 必须是字符串（https URL）']);
      }
      auth = {
        mode: 'oauth',
        ...(scopes ? { scopes } : {}),
        ...(pinnedIssuer ? { pinnedIssuer } : {}),
      };
    } else if (mode !== 'none' && mode !== undefined) {
      throw new McpConfigError(serverId, [
        `auth.mode 只支持 "oauth" | "none"（收到 ${JSON.stringify(mode)}）`,
      ]);
    }
  } else if (authRaw !== undefined) {
    throw new McpConfigError(serverId, ['auth 必须是对象']);
  }

  const transport: McpTransportConfig = {
    kind: 'http',
    url: (url as string).trim(),
    headers,
    protocolMode: 'auto',
    auth,
  };
  return { serverId, transport, configRevision: computeConfigRevision(transport), warnings: [] };
}

/**
 * 生成一次性 server id（宿主设置 UI 新建连接时用；config 身份不含随机数，
 * configRevision 只看 transport 内容）。
 */
export function newServerId(): string {
  return `srv-${randomUUID().slice(0, 8)}`;
}
