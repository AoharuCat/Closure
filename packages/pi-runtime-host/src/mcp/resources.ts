// ── MR-2 M2_BINDING：resources/prompts 面（有界分页 + raw 留存 + 投影）──
//
// 新模块（机械轮聚焦 callTool；resources/prompts/pages 是 M2 brief 明示要求）。
// 消费官方 Client 2.2.0 的公开 list/read 动词：
// - list 动词：显式 `{cursor}` 逐页（per-page 路径不走 SDK 自动聚合/响应缓存；
//   上限由本模块自己持有：页数上限 + 每页条目上限 + 游标循环/跨页重复守卫——
//   E04 分页纪律的 resources 同款）。
// - readResource/getPrompt：raw 先留存（结构克隆 + 深冻结的 origin 封套），
//   然后才是有上限的 text/blob/prompt 投影。远端内容永不直接进可信字段。
// 这些是只读发现动词：无副作用结算，但同样走 owner 的 dispatch guard
// （service 层保证只在 beginDispatch/endDispatch 之间调用这里）。
import type {
  Client,
  GetPromptResult,
  ListResourcesResult,
  ListPromptsResult,
  Prompt,
  PromptMessage,
  ReadResourceResult,
  Resource,
  ResourceContents,
} from '@modelcontextprotocol/client';

/** 分页/守卫/上限违规的 typed 错误（reason 区分；不静默截断不报）。 */
export class McpResourceError extends Error {
  readonly reason:
    | 'duplicate-uri'
    | 'duplicate-prompt'
    | 'page-cap-exceeded'
    | 'cursor-loop'
    | 'page-oversize'
    | 'read-failed';
  constructor(reason: McpResourceError['reason'], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'McpResourceError';
    this.reason = reason;
  }
}

export interface McpListLimits {
  /** 一次聚合 walk 的最大页数（显式逐页；超过 = typed 错误，不静默截断）。 */
  maxPages: number;
  /** 单页条目上限（资源/提示词各自计数；超过 = typed 错误）。 */
  maxPerPage: number;
  /** readResource 单次返回的 contents 条目上限。 */
  maxContentsPerRead: number;
  /** 单条 resource text 的投影上限（字符；超出截断并标注）。 */
  maxTextChars: number;
}

export const DEFAULT_RESOURCE_LIMITS: McpListLimits = {
  maxPages: 8,
  maxPerPage: 512,
  maxContentsPerRead: 64,
  maxTextChars: 200_000,
};

/** resources/prompts 的 origin 封套（与 callTool 封套同纪律：事实元数据）。 */
export interface McpResourceOrigin {
  namespace: 'mcp-resource';
  projectPath: string;
  serverId: string;
  connectionGeneration: number;
  revisions: { config: string };
  receivedAt: number;
}

export interface McpResourceEntry {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

export interface McpListOutcome<TEntry, TRaw> {
  entries: readonly TEntry[];
  /** 每一页的冻结原始结果（raw 留存；不展开不采信）。 */
  rawPages: readonly TRaw[];
  /** 是否在页数上限内收敛（false = 达到上限仍有 nextCursor → typed 错误而非置真）。 */
  exhausted: true;
}

interface ListCallParams {
  /** 显式单页调用（per-page 路径，不写 SDK 响应缓存）。 */
  cursor?: string;
}

/** 逐页 walk 的共享骨架：页数/每页上限、游标循环检测、跨页重复守卫。 */
async function walkPages<TItem, TResult extends { nextCursor?: string }>(
  verb: string,
  fetchPage: (params: ListCallParams) => Promise<TResult>,
  readItems: (page: TResult) => readonly TItem[],
  readKey: (item: TItem) => string,
  limits: McpListLimits,
  keyLabel: string,
): Promise<McpListOutcome<TItem, TResult>> {
  const items: TItem[] = [];
  const rawPages: TResult[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page >= limits.maxPages) {
      throw new McpResourceError(
        'page-cap-exceeded',
        `${verb} 超过页数上限 ${limits.maxPages} 仍未收敛（游标：${cursor ?? '无'}）`,
      );
    }
    const result = await fetchPage(cursor !== undefined ? { cursor } : {});
    const pageItems = readItems(result);
    if (pageItems.length > limits.maxPerPage) {
      throw new McpResourceError(
        'page-oversize',
        `${verb} 单页 ${pageItems.length} 条超过上限 ${limits.maxPerPage}`,
      );
    }
    for (const item of pageItems) {
      const key = readKey(item);
      if (seen.has(key)) {
        throw new McpResourceError(
          keyLabel === 'uri' ? 'duplicate-uri' : 'duplicate-prompt',
          `${verb} 跨页重复 ${keyLabel}：${key}（拒绝整个聚合，不静默去重）`,
        );
      }
      seen.add(key);
      items.push(item);
    }
    rawPages.push(deepFreezeClone(result));
    cursor = result.nextCursor;
    if (cursor === undefined) break;
    if (cursor === '') {
      throw new McpResourceError(
        'cursor-loop',
        `${verb} 第 ${page + 1} 页返回空 nextCursor（协议违约）`,
      );
    }
  }
  return { entries: items, rawPages, exhausted: true };
}

/** listResources：投影条目 + 每页 raw 留存。 */
export async function listMcpResources(
  client: Client,
  origin: McpResourceOrigin,
  limits: McpListLimits = DEFAULT_RESOURCE_LIMITS,
): Promise<{
  entries: readonly McpResourceEntry[];
  rawPages: readonly ListResourcesResult[];
  origin: McpResourceOrigin;
}> {
  const walk = await walkPages<Resource, ListResourcesResult>(
    'resources/list',
    (params) => client.listResources(params, { cacheMode: 'bypass' }),
    (page) => page.resources ?? [],
    (r) => r.uri,
    limits,
    'uri',
  );
  void origin; // origin 用于 read 封套；list 结果本身以 rawPages 留存
  return { entries: walk.entries.map(projectResource), rawPages: walk.rawPages, origin };
}

function projectResource(r: Resource): McpResourceEntry {
  return {
    uri: r.uri,
    ...(r.name !== undefined ? { name: r.name } : {}),
    ...(r.title !== undefined ? { title: r.title } : {}),
    ...(r.description !== undefined ? { description: r.description } : {}),
    ...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
    ...(r.size !== undefined ? { size: r.size } : {}),
  };
}

export interface McpPromptEntry {
  name: string;
  title?: string;
  description?: string;
  arguments?: readonly { name: string; description?: string; required?: boolean }[];
}

/** listPrompts：投影条目 + 每页 raw 留存。 */
export async function listMcpPrompts(
  client: Client,
  limits: McpListLimits = DEFAULT_RESOURCE_LIMITS,
): Promise<{ entries: readonly McpPromptEntry[]; rawPages: readonly ListPromptsResult[] }> {
  const walk = await walkPages<Prompt, ListPromptsResult>(
    'prompts/list',
    (params) => client.listPrompts(params, { cacheMode: 'bypass' }),
    (page) => page.prompts ?? [],
    (p) => p.name,
    limits,
    'name',
  );
  return { entries: walk.entries.map(projectPrompt), rawPages: walk.rawPages };
}

function projectPrompt(p: Prompt): McpPromptEntry {
  return {
    name: p.name,
    ...(p.title !== undefined ? { title: p.title } : {}),
    ...(p.description !== undefined ? { description: p.description } : {}),
    ...(p.arguments !== undefined
      ? {
          arguments: p.arguments.map((a) => ({
            name: a.name,
            ...(a.description !== undefined ? { description: a.description } : {}),
            ...(a.required !== undefined ? { required: a.required } : {}),
          })),
        }
      : {}),
  };
}

// ─── readResource ───

export interface McpResourceReadEnvelope {
  origin: McpResourceOrigin;
  /** 冻结的完整 ReadResourceResult（raw 留存：text 原文/blob base64/_meta 全保）。 */
  raw: ReadResourceResult;
}

export interface McpResourceView {
  ok: true;
  /** 拼接各 content 的 text（每条独立截断并标注）。 */
  text: string;
  /** blob 内容只暴露 base64 字节长度（不无条件解码注入上下文）。 */
  blobByteLengths: readonly number[];
  mimeTypes: readonly (string | undefined)[];
  notes: readonly string[];
}

export interface McpResourceReadOutcome {
  envelope: McpResourceReadEnvelope;
  view: McpResourceView;
}

/** readResource：raw 封套先留存 → 有上限 text 投影（blob 只记长度）。 */
export async function readMcpResource(
  client: Client,
  origin: McpResourceOrigin,
  uri: string,
  limits: McpListLimits = DEFAULT_RESOURCE_LIMITS,
): Promise<McpResourceReadOutcome> {
  let result: ReadResourceResult;
  try {
    result = await client.readResource({ uri }, { cacheMode: 'bypass' });
  } catch (error) {
    throw new McpResourceError(
      'read-failed',
      `resources/read ${uri} 失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const contents = result.contents ?? [];
  if (contents.length > limits.maxContentsPerRead) {
    throw new McpResourceError(
      'page-oversize',
      `resources/read ${uri} 返回 ${contents.length} 条 contents 超过上限 ${limits.maxContentsPerRead}`,
    );
  }
  // 封套整体深冻结（raw 留存的不可变纪律对 envelope 顶层同样成立）。
  const envelope: McpResourceReadEnvelope = deepFreezeClone({ origin, raw: result });
  const parts: string[] = [];
  const blobByteLengths: number[] = [];
  const mimeTypes: (string | undefined)[] = [];
  const notes: string[] = [];
  contents.forEach((c: ResourceContents, index) => {
    mimeTypes.push(c.mimeType);
    const text = (c as { text?: unknown }).text;
    if (typeof text === 'string') {
      if (text.length > limits.maxTextChars) {
        parts.push(text.slice(0, limits.maxTextChars));
        notes.push(`content[${index}] text 截断：${text.length} → ${limits.maxTextChars} 字符`);
      } else {
        parts.push(text);
      }
      return;
    }
    const blob = (c as { blob?: unknown }).blob;
    if (typeof blob === 'string') {
      // base64 长度 ≈ 4/3 字节；只记录，不解码（消费方显式请求才解码）。
      blobByteLengths.push(Math.floor((blob.length * 3) / 4));
      notes.push(`content[${index}] blob（${c.mimeType ?? '未知类型'}，未解码注入）`);
      return;
    }
    notes.push(`content[${index}] 既无 text 也无 blob（协议违约形状，已 raw 留存）`);
  });
  return {
    envelope,
    view: { ok: true, text: parts.join('\n'), blobByteLengths, mimeTypes, notes },
  };
}

// ─── getPrompt ───

export interface McpPromptGetEnvelope {
  origin: McpResourceOrigin;
  /** 冻结的完整 GetPromptResult（messages 原文 raw 留存）。 */
  raw: GetPromptResult;
}

export interface McpPromptView {
  ok: true;
  /** 按消息顺序投影的 text（每条独立截断并标注）。 */
  text: string;
  roles: readonly string[];
  /** 非 text 内容块（image/audio/resource_link/embedded）只计数不展开。 */
  nonTextBlocks: number;
  notes: readonly string[];
}

/** getPrompt：raw 封套先留存 → 有上限 text 投影。 */
export async function getMcpPrompt(
  client: Client,
  origin: McpResourceOrigin,
  name: string,
  args: Record<string, string> = {},
  limits: McpListLimits = DEFAULT_RESOURCE_LIMITS,
): Promise<{ envelope: McpPromptGetEnvelope; view: McpPromptView }> {
  const result = await client.getPrompt({ name, arguments: args });
  const envelope: McpPromptGetEnvelope = deepFreezeClone({ origin, raw: result });
  const parts: string[] = [];
  const roles: string[] = [];
  const notes: string[] = [];
  let nonText = 0;
  for (const message of (result.messages ?? []) as PromptMessage[]) {
    roles.push(message.role);
    const content = message.content as { type?: string; text?: unknown };
    if (content?.type === 'text' && typeof content.text === 'string') {
      if (content.text.length > limits.maxTextChars) {
        parts.push(content.text.slice(0, limits.maxTextChars));
        notes.push(
          `prompt 消息（${message.role}）text 截断：${content.text.length} → ${limits.maxTextChars} 字符`,
        );
      } else {
        parts.push(content.text);
      }
    } else {
      nonText += 1;
      notes.push(
        `prompt 消息（${message.role}）含 ${String(content?.type ?? '未知')} 内容块（raw 已留存，未投影）`,
      );
    }
  }
  return {
    envelope,
    view: { ok: true, text: parts.join('\n'), roles, nonTextBlocks: nonText, notes },
  };
}

// ─── 共享：结构克隆 + 深冻结（raw 留存的不可变纪律）───

function deepFreezeClone<T>(value: T): T {
  const clone = structuredClone(value) as unknown;
  deepFreeze(clone);
  return clone as T;
}

function deepFreeze(value: unknown): void {
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
}
