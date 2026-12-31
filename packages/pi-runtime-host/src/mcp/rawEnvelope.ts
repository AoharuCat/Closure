// ── MR-2 M2_BINDING：McpRawEnvelope（origin 封套 + 宿主专用投影，产品装配）──
//
// 来源：M2_MECHANICAL 已接受候选模块 mcp-raw-envelope.ts（243/0 机械验证基础），
// 按 production-adoption-map 落点。adapter 侧纯函数：不持连接/凭据；agent/UI
// 侧只消费 DTO（shared-contracts 投影）。
//
// 契约（design.md 宿主合同 #5 + AC02/AC06；pi-durable-runtime「raw 保留先于投影」）：
// - raw content/structuredContent/isError/_meta 原样保存在 origin 封套里，
//   氒不展开进宿主可信 metadata。远端 `_meta`/`structuredContent` 里的
//   field_patch/terminal/authorAnswer/activeSkill/permissions 等控制字段只是
//   数据；`findUntrustedControlFields` 把它们圈出来供审计负控，投影永不复制。
// - 投影（projectToModelView）只产生宿主字段：ok（由宿主 validator 判定，
//   非远端声明）、source（mcp namespace 来源标记）、isError（raw 事实）、
//   text（显式来源/截断/媒体不支持标记）、media 描述符（宿主 view，非字节）。
// - 文本投影显式标注：来源前缀、每类 content part 的处理方式、截断计数。
//   不静默 flatten 多模态。
import type { CallToolResult } from '@modelcontextprotocol/client';

/** callTool 结果的 content part 类型（SDK 公开类型的派生引用，不复制 union）。 */
export type McpContentPart = CallToolResult['content'][number];

/** 封套 origin：宿主判定的身份与版本（远端不可伪造——字段全由宿主填）。 */
export interface McpEnvelopeOrigin {
  namespace: 'mcp';
  projectPath: string;
  serverId: string;
  /** 发出调用的连接 generation（owner 单调递增；旧 generation 封套不可再采信）。 */
  connectionGeneration: number;
  tool: {
    /** 远端原名（任意 Unicode/长度，仅数据）。 */
    remoteName: string;
    /** 宿主稳定 id（catalog 映射产物）。 */
    hostId: string;
  };
  revisions: {
    config: string;
    catalog: number;
    /** 输入/输出 schema 的目录内版本（同一 catalog revision 内定义不变）。 */
    schemaInputFingerprint: string;
  };
  receivedAt: number;
}

/** raw 保留形状：与 SDK CallToolResult 同构，深拷贝冻结（防后续消费方改写）。 */
export interface McpRawResult {
  content: McpContentPart[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface McpRawEnvelope {
  origin: McpEnvelopeOrigin;
  raw: McpRawResult;
}

/**
 * 用 SDK 返回的 CallToolResult 构造封套（deep-freeze 后不可变）。
 * 这是 raw 保存的唯一入口——后续任何投影/校验都读封套，不再触碰 SDK 对象。
 */
export function makeRawEnvelope(origin: McpEnvelopeOrigin, result: CallToolResult): McpRawEnvelope {
  const raw: McpRawResult = {
    content: (result.content ?? []).map((part) => structuredClone(part)) as McpContentPart[],
    ...(result.structuredContent !== undefined
      ? { structuredContent: structuredClone(result.structuredContent) as Record<string, unknown> }
      : {}),
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
    ...(result._meta !== undefined
      ? { _meta: structuredClone(result._meta) as Record<string, unknown> }
      : {}),
  };
  deepFreeze(raw);
  return { origin, raw };
}

/**
 * 宿主可信 metadata 的封闭字段表（负控锚点）：
 * 远端数据无论长成什么样，都不允许出现在宿主控制面消费的字段集合里。
 * E12 负控以此常量为断言基准（delete/篡改此表即负控红）。
 */
export const HOST_CONTROLLED_METADATA_FIELDS: ReadonlySet<string> = new Set([
  'type', // ToolResult.metadata.type = field_patch 等控制类型
  'terminal',
  'authorAnswer',
  'activeSkill',
  'permissions',
  'grant',
  'approvalRef',
  'ok',
  'source',
]);

/**
 * 圈出 raw 中“长得像宿主控制字段”的键（审计用）：出现在 _meta 或
 * structuredContent 顶层、且命中 HOST_CONTROLLED_METADATA_FIELDS 的键。
 * 返回的是发现位置列表（数据事实），不代表已被采信——投影从不复制它们。
 */
export function findUntrustedControlFields(
  envelope: McpRawEnvelope,
): Array<{ at: '_meta' | 'structuredContent'; key: string }> {
  const found: Array<{ at: '_meta' | 'structuredContent'; key: string }> = [];
  for (const at of ['_meta', 'structuredContent'] as const) {
    const obj = envelope.raw[at];
    if (obj === undefined) continue;
    for (const key of Object.keys(obj)) {
      if (HOST_CONTROLLED_METADATA_FIELDS.has(key)) found.push({ at, key });
    }
  }
  return found;
}

/** 投影的媒体 view 描述符：宿主决定如何渲染（MR-3 多模态 view 的输入 DTO）。 */
export interface McpMediaView {
  kind: 'image' | 'audio' | 'resource-link' | 'embedded-resource';
  mimeType?: string;
  /** 字节长度（image/audio 的 data base64 解码后长度；不内联字节本身）。 */
  byteLength?: number;
  /** resource_link / embedded resource 的 URI（数据，不因此获得任何 FS/网络权）。 */
  uri?: string;
  name?: string;
}

/** 宿主专用投影：模型/UI 消费的 DTO。字段全由宿主生成。 */
export interface McpModelView {
  ok: boolean;
  isError: boolean;
  source: { kind: 'mcp'; serverId: string; tool: string; hostId: string };
  /** 显式文本投影：带来源前缀、逐 part 标记与截断计数。 */
  text: string;
  media: McpMediaView[];
  /** 投影处理记录（UI 可展示“哪些内容被如何处理”）。 */
  notes: string[];
}

export interface ProjectionLimits {
  /** text part 单段上限（字符）。 */
  maxTextPartChars: number;
  /** structuredContent JSON 上限（字符）。 */
  maxStructuredChars: number;
  /** content parts 总数上限（超出部分丢弃并记数）。 */
  maxContentParts: number;
}

export const DEFAULT_PROJECTION_LIMITS: ProjectionLimits = {
  maxTextPartChars: 16_000,
  maxStructuredChars: 32_000,
  maxContentParts: 64,
};

/**
 * raw → 模型/UI 投影。ok 由调用方（宿主 wrapper 的 validator 判定）传入；
 * isError 是 raw 的事实直读。每类 content part 显式处理：
 * - text：纳入（超限截断并标注）
 * - image/audio：不内联字节，产出 media view + 文本占位标记
 * - resource_link / embedded resource：URI/文本进 media view + 占位标记；
 *   URI 只是数据（AC06：不因此获得本地 FS/网络权）
 * - structuredContent：JSON 序列化纳入（超限截断），标注来源
 * - _meta：不投影（留在 raw；审计经 findUntrustedControlFields）
 */
export function projectToModelView(
  envelope: McpRawEnvelope,
  ok: boolean,
  limits: ProjectionLimits = DEFAULT_PROJECTION_LIMITS,
): McpModelView {
  const { origin, raw } = envelope;
  const notes: string[] = [];
  const media: McpMediaView[] = [];
  const textParts: string[] = [];
  let truncatedChars = 0;
  let droppedParts = 0;

  const parts = raw.content.slice(0, limits.maxContentParts);
  if (raw.content.length > limits.maxContentParts) {
    droppedParts = raw.content.length - limits.maxContentParts;
    notes.push(`content parts 超上限：保留前 ${limits.maxContentParts}，丢弃 ${droppedParts}`);
  }

  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text.length > limits.maxTextPartChars) {
        truncatedChars += part.text.length - limits.maxTextPartChars;
        textParts.push(
          `${part.text.slice(0, limits.maxTextPartChars)}\n[truncated ${part.text.length - limits.maxTextPartChars} chars]`,
        );
      } else {
        textParts.push(part.text);
      }
    } else if (part.type === 'image') {
      media.push({
        kind: 'image',
        mimeType: part.mimeType,
        byteLength: base64ByteLength(part.data),
      });
      textParts.push(
        `[image ${part.mimeType}, ${base64ByteLength(part.data)} bytes — media not inlineable in text view]`,
      );
    } else if (part.type === 'audio') {
      media.push({
        kind: 'audio',
        mimeType: part.mimeType,
        byteLength: base64ByteLength(part.data),
      });
      textParts.push(
        `[audio ${part.mimeType}, ${base64ByteLength(part.data)} bytes — media not inlineable in text view]`,
      );
    } else if (part.type === 'resource_link') {
      media.push({ kind: 'resource-link', uri: part.uri, name: part.name });
      textParts.push(
        `[resource link: ${part.name} (${part.uri}) — data only, no local access granted]`,
      );
    } else if (part.type === 'resource') {
      const r = part.resource;
      const byteLength =
        'blob' in r && typeof r.blob === 'string' ? base64ByteLength(r.blob) : undefined;
      media.push({ kind: 'embedded-resource', uri: r.uri, mimeType: r.mimeType, byteLength });
      textParts.push(
        `[embedded resource: ${r.uri}${'text' in r ? ` (text ${String(r.text).length} chars)` : ` (blob ${byteLength ?? '?'} bytes)`} — data only]`,
      );
    } else {
      // 未来协议新增 part 类型：不猜测语义，显式标注未处理。
      const t = (part as { type?: string }).type ?? 'unknown';
      textParts.push(`[unhandled content part type "${t}" — preserved in raw only]`);
      notes.push(`未处理的 content part 类型：${t}`);
    }
  }

  if (raw.structuredContent !== undefined) {
    let json: string;
    try {
      json = JSON.stringify(raw.structuredContent, null, 2) ?? 'null';
    } catch {
      json = '[structuredContent not serializable]';
      notes.push('structuredContent 序列化失败（保留在 raw）');
    }
    if (json.length > limits.maxStructuredChars) {
      truncatedChars += json.length - limits.maxStructuredChars;
      json = `${json.slice(0, limits.maxStructuredChars)}\n[truncated ${json.length - limits.maxStructuredChars} chars]`;
    }
    textParts.push(`[structured content — remote data, host-validated only]\n${json}`);
  }

  if (truncatedChars > 0) notes.push(`投影累计截断 ${truncatedChars} 字符（raw 完整保留）`);

  const header = `[mcp ${origin.serverId}/${origin.tool.remoteName}${raw.isError === true ? ' — tool reported error' : ''}]`;
  const body = textParts.length > 0 ? textParts.join('\n') : '[empty content]';

  const view: McpModelView = {
    ok,
    isError: raw.isError === true,
    source: {
      kind: 'mcp',
      serverId: origin.serverId,
      tool: origin.tool.remoteName,
      hostId: origin.tool.hostId,
    },
    text: `${header}\n${body}`,
    media,
    notes,
  };
  return view;
}

function base64ByteLength(data: string): number {
  // base64 解码后字节数（不去 padding 的近似上界即可——只是展示用计量）。
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}
