// ── MR-2 M2_BINDING：ExternalToolCatalog（名称映射/revision/快照事务，产品装配）──
//
// 来源：M2_MECHANICAL 已接受候选模块 mcp-catalog.ts（243/0 机械验证基础），按
// production-adoption-map 落点。diff→Durable registry 的接线由 MR-3 唯一
// registry owner 执行（本模块只是「验证过的定义输入 + 连接映射」）。
//
// 契约（design.md 宿主合同 #2 + AC03/AC06；durable-integration-contract 单一责任）：
// - 这是「验证过的定义输入 + 连接映射」，NOT 第二运行 registry。唯一可执行
//   registry 是 MR-3 Durable registry；本 catalog 的快照是它的输入与撤销依据。
// - 原名 ↔ provider-safe name ↔ host mcp:id 三向可逆映射；任意 Unicode/超长
//   远端名经 sanitize + 稳定 hash 后缀，不覆盖 builtin（reserved 前缀拒收）。
// - 快照是事务：duplicate 名/schema 缺失/超上限 → 整体拒绝（半快照绝不成为
//   权限输入）；apply 时 connectionGeneration 过期 → 拒绝（stale-generation）。
// - update 原子替换 + tombstone：被移除的 hostId 记入墓碑，旧 id 的后续解析
//   fail closed（不是 not-found 回退到别的工具）。
// - annotations 只作为数据透传（远端 hint 不签权）。
import { createHash } from 'node:crypto';
import type { Tool, ToolAnnotations } from '@modelcontextprotocol/client';

/** catalog 错误：所有快照/解析失败共用的 typed 基类。 */
export class McpCatalogError extends Error {
  readonly code:
    | 'duplicate-tool'
    | 'invalid-schema'
    | 'limit-exceeded'
    | 'reserved-id'
    | 'stale-generation'
    | 'tombstoned'
    | 'unknown-tool'
    | 'invalid-snapshot';
  constructor(code: McpCatalogError['code'], message: string) {
    super(message);
    this.name = 'McpCatalogError';
    this.code = code;
  }
}

export interface CatalogToolEntry {
  /** 宿主稳定 id：`mcp:<serverId>:<safeName>`。 */
  hostId: string;
  /** 远端原名（任意 Unicode/长度）。 */
  remoteName: string;
  /** provider-safe 名（受限字符集 + 稳定后缀），给 Pi registry/tool 面用。 */
  providerSafeName: string;
  description?: string;
  title?: string;
  inputSchema: Tool['inputSchema'];
  outputSchema?: Tool['outputSchema'];
  /** 远端 hint——数据，不参与授权判定。 */
  annotations?: ToolAnnotations;
  /** 该定义进入 catalog 时的 revision（后续 admission 绑定用）。 */
  catalogRevision: number;
  /** 采得该定义的连接 generation。 */
  connectionGeneration: number;
  inputFingerprint: string;
}

export interface CatalogLimits {
  maxTools: number;
  maxNameChars: number;
}

export const DEFAULT_CATALOG_LIMITS: CatalogLimits = { maxTools: 512, maxNameChars: 512 };

const SAFE_NAME_CHARSET = /[^a-zA-Z0-9_-]/g;

/** 把远端任意名转成 provider-safe 名：受限字符集 + 长度帽 + 冲突稳定后缀。 */
export function toProviderSafeName(remoteName: string, maxNameChars: number): string {
  const sanitized = remoteName.replace(SAFE_NAME_CHARSET, '_');
  const hash = createHash('sha256').update(remoteName, 'utf8').digest('hex').slice(0, 8);
  const budget = Math.max(8, maxNameChars - 9); // 留 `-<hash8>` 的空间
  const base = sanitized.length > budget ? sanitized.slice(0, budget) : sanitized;
  const asciiSafe = /^([a-zA-Z0-9_-])+$/.test(base) ? base : `t_${hash}`;
  return `${asciiSafe}-${hash}`;
}

/** 快照事务：discovery 收集页 → 校验 → 原子 apply。 */
export class CatalogSnapshotTransaction {
  private readonly entries = new Map<string, Tool>(); // remoteName -> Tool（重复名检测）
  private closed = false;

  constructor(
    private readonly serverId: string,
    private readonly connectionGeneration: number,
    private readonly limits: CatalogLimits,
    private readonly reservedHostPrefixes: readonly string[],
  ) {}

  addPage(tools: readonly Tool[]): void {
    if (this.closed)
      throw new McpCatalogError('invalid-snapshot', '快照已关闭（committed/aborted）');
    for (const tool of tools) {
      if (typeof tool?.name !== 'string' || !tool.name) {
        throw new McpCatalogError('invalid-schema', '工具缺少 name');
      }
      if (this.entries.has(tool.name)) {
        throw new McpCatalogError('duplicate-tool', `远端返回重复工具名：${tool.name}`);
      }
      if (this.entries.size >= this.limits.maxTools) {
        throw new McpCatalogError(
          'limit-exceeded',
          `工具数超过上限 ${this.limits.maxTools}（在 ${tool.name} 处截停）`,
        );
      }
      if (tool.name.length > this.limits.maxNameChars) {
        throw new McpCatalogError(
          'limit-exceeded',
          `工具名超长：${tool.name.length} > ${this.limits.maxNameChars}`,
        );
      }
      if (!isValidInputSchema(tool.inputSchema)) {
        throw new McpCatalogError(
          'invalid-schema',
          `工具 ${tool.name} 的 inputSchema 无效（必须是 type:"object" 的 JSON Schema 对象）`,
        );
      }
      this.entries.set(tool.name, tool);
    }
  }

  /** 校验 + 生成条目集（不落 catalog）。 */
  build(currentGeneration: number, currentRevision: number): CatalogToolEntry[] {
    if (this.connectionGeneration !== currentGeneration) {
      throw new McpCatalogError(
        'stale-generation',
        `快照来自 generation ${this.connectionGeneration}，当前是 ${currentGeneration}（连接已换代，快照作废）`,
      );
    }
    const entries: CatalogToolEntry[] = [];
    const safeNames = new Set<string>();
    const hostIds = new Set<string>();
    for (const [remoteName, tool] of this.entries) {
      const safeName = toProviderSafeName(remoteName, this.limits.maxNameChars);
      if (safeNames.has(safeName)) {
        // sha256 后缀下理论上不可达（同名已被 duplicate 检测拦截）——防御性拒绝。
        throw new McpCatalogError(
          'duplicate-tool',
          `provider-safe 名冲突：${safeName}（${remoteName}）`,
        );
      }
      const hostId = `mcp:${this.serverId}:${safeName}`;
      if (hostIds.has(hostId)) {
        throw new McpCatalogError('duplicate-tool', `host id 冲突：${hostId}`);
      }
      for (const prefix of this.reservedHostPrefixes) {
        if (safeName.startsWith(prefix) || hostId.startsWith(prefix)) {
          throw new McpCatalogError(
            'reserved-id',
            `工具名占用了保留前缀 "${prefix}"（builtin 命名空间不可覆盖）：${remoteName}`,
          );
        }
      }
      safeNames.add(safeName);
      hostIds.add(hostId);
      entries.push({
        hostId,
        remoteName,
        providerSafeName: safeName,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        ...(tool.title !== undefined ? { title: tool.title } : {}),
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
        catalogRevision: currentRevision + 1, // 将生效的 revision（apply 时复核）
        connectionGeneration: this.connectionGeneration,
        inputFingerprint: fingerprint(tool.inputSchema),
      });
    }
    return entries;
  }

  close(): void {
    this.closed = true;
  }
}

function isValidInputSchema(schema: unknown): schema is Tool['inputSchema'] {
  if (typeof schema !== 'object' || schema === null) return false;
  const s = schema as { type?: unknown };
  return s.type === 'object';
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex').slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface CatalogDiff {
  revision: number;
  added: CatalogToolEntry[];
  updated: CatalogToolEntry[];
  removed: string[]; // hostIds
}

/**
 * 每个 (project, serverId, owner) 一个实例。不是全局 registry——
 * 只服务「验证过的定义输入 + 连接映射」。
 */
export class ExternalToolCatalog {
  private revision = 0;
  private readonly entries = new Map<string, CatalogToolEntry>(); // hostId -> entry
  private readonly byRemoteName = new Map<string, string>(); // remoteName -> hostId
  private readonly tombstones = new Set<string>();

  constructor(
    private readonly serverId: string,
    private readonly limits: CatalogLimits = DEFAULT_CATALOG_LIMITS,
    private readonly reservedHostPrefixes: readonly string[] = ['builtin_', 'orison_', 'closure_'],
  ) {}

  get currentRevision(): number {
    return this.revision;
  }

  /** 开快照事务（discovery 前调用；connectionGeneration 绑定此后不可变）。 */
  beginSnapshot(connectionGeneration: number): CatalogSnapshotTransaction {
    return new CatalogSnapshotTransaction(
      this.serverId,
      connectionGeneration,
      this.limits,
      this.reservedHostPrefixes,
    );
  }

  /**
   * 原子应用快照：全量替换 + tombstone 移除项 + revision 递增。
   * generation 再校验（build 与 apply 之间 owner 可能已换代）。
   */
  applySnapshot(txn: CatalogSnapshotTransaction, currentGeneration: number): CatalogDiff {
    const entries = txn.build(currentGeneration, this.revision);
    txn.close();

    const nextByHostId = new Map(entries.map((e) => [e.hostId, e]));
    const added: CatalogToolEntry[] = [];
    const updated: CatalogToolEntry[] = [];
    const removed: string[] = [];
    for (const entry of entries) {
      const prev = this.entries.get(entry.hostId);
      if (prev === undefined) added.push(entry);
      else if (
        prev.inputFingerprint !== entry.inputFingerprint ||
        prev.remoteName !== entry.remoteName ||
        JSON.stringify(prev.outputSchema) !== JSON.stringify(entry.outputSchema)
      ) {
        updated.push(entry);
      }
    }
    for (const hostId of this.entries.keys()) {
      if (!nextByHostId.has(hostId)) removed.push(hostId);
    }

    this.revision += 1;
    this.entries.clear();
    this.byRemoteName.clear();
    for (const entry of entries) {
      this.entries.set(entry.hostId, entry);
      this.byRemoteName.set(entry.remoteName, entry.hostId);
    }
    for (const hostId of removed) this.tombstones.add(hostId);

    return { revision: this.revision, added, updated, removed };
  }

  /** 清空并 tombstone 全部（unregister/server 关闭/项目关闭）。 */
  unregisterAll(): { revision: number; removed: string[] } {
    const removed = [...this.entries.keys()];
    this.revision += 1;
    this.entries.clear();
    this.byRemoteName.clear();
    for (const hostId of removed) this.tombstones.add(hostId);
    return { revision: this.revision, removed };
  }

  resolveByHostId(hostId: string): CatalogToolEntry {
    if (this.tombstones.has(hostId)) {
      throw new McpCatalogError(
        'tombstoned',
        `工具 ${hostId} 已被移除（tombstone）——旧 id fail closed，不回退`,
      );
    }
    const entry = this.entries.get(hostId);
    if (entry === undefined) {
      throw new McpCatalogError('unknown-tool', `未知工具 hostId：${hostId}`);
    }
    return entry;
  }

  resolveByRemoteName(remoteName: string): CatalogToolEntry {
    const hostId = this.byRemoteName.get(remoteName);
    if (hostId === undefined) {
      throw new McpCatalogError('unknown-tool', `未知远端工具名：${remoteName}`);
    }
    return this.resolveByHostId(hostId);
  }

  list(): CatalogToolEntry[] {
    return [...this.entries.values()];
  }

  isTombstoned(hostId: string): boolean {
    return this.tombstones.has(hostId);
  }
}
