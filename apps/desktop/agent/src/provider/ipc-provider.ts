import type {
  SessionImagePointer,
  SessionInlineImage,
  SessionMessage,
  ToolCall,
  ToolDefinition,
} from '../types';
import type { CacheConfig } from '../context/contextManager';
import {
  ANTHROPIC_MAX_CACHE_BREAKPOINTS,
  DEFAULT_STABLE_PREFIX_MIN_CHARS,
  type GenerateFallbackEntry,
  type GenerationLane,
  type ModelFallbackSwitchEvent,
  type StablePrefixBlockInput,
  type StablePrefixCategory,
  type ThinkingControl,
} from '@closure/shared-contracts';
import { coerceToolArgumentsByJsonSchema } from '@closure/shared-contracts/agent-tools';
import { toolInputJsonSchema } from '../tool/jsonSchema';
import {
  buildVisualEvidenceInlineImages,
  clampSessionInlineImages,
  formatCanonicalVisualEvidenceTextBlock,
  normalizeCanonicalVisualEvidence,
} from '../nodes/visual-canon-evidence';
import {
  CANONICAL_ROLE_TABLE,
  ONE_SHOT_EXECUTION_PROFILE,
  normalizeCanonicalRole,
  resolveExecutionProfile,
} from './roleTable';

export {
  CANONICAL_MESSAGE_ROLES,
  CANONICAL_ROLE_TABLE,
  ONE_SHOT_EXECUTION_PROFILE,
  normalizeCanonicalRole,
  downgradeDeveloperRoleMessages,
  resolveExecutionProfile,
  type CanonicalMessageRole,
  type UnifiedExecutionProfile,
} from './roleTable';

export interface GenerateOptions {
  /** Native chapter caller metadata only; never serialized into ordinary model/API payloads. */
  nativeJsonCompletion?: import('@closure/shared-contracts').PiNativeJsonCompletionAllowance;
  modelRef?: { keyId: string; modelId: string };
  temperature?: number;
  maxTokens?: number;
  /**
   * S4b（task 08-25 design §1.2/§2）：档位思考策略（assignment 归一后的统一档位）。
   * undefined = auto——请求不带 thinking 字段 = 厂商默认（字节级零变化）；协议层按
   * (protocol, thinkingKind) 翻译注入（S2 applyThinkingControls 单源）。
   */
  thinking?: ThinkingControl;
  /**
   * dogfood R2 #7：派发车道。`background`（child agent / 写章链——顶配思考任务首字节
   * 可合法迟到数分钟）→ 协议层 240s 首事件窗 + 有界（600s cap）单次非流式回退；
   * undefined = dialogue 语义（leader 对话 60s 窗，超时直抛——T1 D2 红线原样）。
   * 序列化进 request.lane，由 shell 网关透传到 ProtocolCallContext。
   */
  lane?: GenerationLane;
  /**
   * Streaming chunk callback (dogfood T1 Stage 1): when present the request
   * takes the streaming path at the shell seam and each incremental chunk is
   * forwarded here. All existing call sites (runLoop / chain nodes /
   * summarizer) omit it — byte-identical to the pre-streaming behaviour.
   */
  onDelta?: (d: GenerationDelta) => void;
  /**
   * CR-44（dogfood R2）：会话 id——messagesToPayload 合成悬空 toolCall 中断 stub 时打一行
   * console.debug 溯源（wire fiction vs disk truth 双源可追；只带 id 不打内容）。additive
   * optional：装配点逐个接线（leader 两车道 + 子 agent 派发族），未接的调用日志降级 'unknown'。
   */
  sessionId?: string;
  /**
   * MR-3 D5 original-scope correction（root 2026-10-06）：显式逻辑调用身份（native
   * one-shot 路由契约）。key = 调用方稳定主体/步骤锚（可含调用方自己的修订标记，
   * 如 llm-node 的 `node:<nodeId>:<role>:rev-<userRev>`）；attempt = 刻意再调用计数
   *（llm-node 解析修复轮递增——同 conversation 新子调用、同累计预算谱系）。
   * undefined = 该到达未声明逻辑身份（ad-hoc）：路由按「刻意互异」处理（唯一 key，
   * 无去重主张）。序列化进 request.invocation（zod additive）。
   */
  invocation?: { key: string; attempt?: number };
  /**
   * 09-12 agy provider（design §2 会话键贯穿）：逻辑会话键——session-capable provider
   *（Antigravity CLI 常驻会话驱动）按键 `(sessionKey, keyId, modelId)` 复用温进程、增量
   * 发送。undefined = 单发冷路径（per-call spawn，零常驻态）。装配点：leader 对话车道 /
   * 写手 agent 循环 / 链 run（design §3.1）；每处 key = 该逻辑会话的稳定 id。
   */
  sessionKey?: string;
  /**
   * 09-12 子2 fallback chains（design §4）：有序回退链（wire 形态——assignmentFallbackChain
   * 归一的 `{ref, thinking}` 条目）。undefined/空 = 零默认链（网关单模型直通，字节级现行为）。
   * 纯用户配置零注入：链只来自 task-models sidecar 的显式 fallbacks 条目。
   */
  fallbacks?: GenerateFallbackEntry[];
  /**
   * 09-12 usage-panel（design §2 task_type 列）：任务档位/流程标签（'dialogue' /
   * 'writer-draft' / 'vision-relay' / 'doc-summary' / 'context-summary'…自由值——
   * 词表演进归调用方，ledger 列不设 CHECK 同因。注意：拆书/蒸馏管线〔deconLlmCore /
   * craftDistillLlmCore〕实发 **input.slot 档位值**（extraction 等），不存在字面
   * 'decon' 发射）。undefined = 未标注（NULL 组）。两态纪律 mirror sessionKey：''
   * 归一为缺席（schema transform 双保险——agent 缝 as any 直调豁免 zod parse）。
   */
  taskType?: string;
  /**
   * C 批（09-12 system 稳定化 / C3.4）：Anthropic 显式 prompt-cache 断点开关——请求级
   * 协议事实（协议层 buildAnthropicBody 消费：system 尾块 + 对话尾块双断点 ≤4 帽）。
   * undefined/false = 不注入（wire body 字节级零变化）；OpenAI 路径读而不动（隐式
   * 前缀缓存无协议字段）、agy 路径 mirror 内建（flag 天然无效）。装配点：leader
   * dialogue 两车道（sendMessage / streamMessage generate opts）；链/child/摘要车道零装配。
   */
  cacheControl?: boolean;
  /**
   * Wave 18C: Optional stable-prefix registry scope key (or inline prefix blocks) used when
   * `cacheControl === true` to attach Anthropic `cache_control: { type: 'ephemeral' }`
   * deterministically under the strict 4-breakpoint ceiling.
   */
  stablePrefixScope?: string;
  stablePrefixes?: readonly StablePrefixBlockInput[];
  /**
   * 09-12 子2（design §7）：模型切换回调——网关环每次推进时回传（from 失败家解析身份 /
   * to 接管条目 / reason 分类摘要 / attempt 序号）。装配点（leader 对话车道 / dispatch
   * child / 链 writer 循环）转成 'model-fallback' 运行期事件；未传的调用面由网关
   * logger.warn 兜底可见。与 onDelta 同族：本包保持 provider-agnostic，形态在此本地声明
   *（与 shell FallbackSwitchEvent 结构一致）。
   */
  onFallback?: (event: ModelFallbackSwitch) => void;
  /** Unified single-route execution ceiling (`oneshot` is simply `maxRounds: 1, tools: []`). */
  maxRounds?: number;
}

/**
 * 09-12 子2：模型切换事件。CR-15（09-12 子2 CR 批）形态单源 = shared-contracts
 * `ModelFallbackSwitchEvent`（contracts/generation.ts）——shell FallbackSwitchEvent 同引
 * 该契约类型，本包不再本地重声明结构（GenerationDelta 的本地声明先例在此让位：
 * generation.ts 同包已有契约定义）。
 */
export type ModelFallbackSwitch = ModelFallbackSwitchEvent;

export interface GenerateResult {
  content: string;
  toolCalls?: Array<ToolCall & { thoughtSignature?: string }>;
  finishReason: string;
  /**
   * Aggregated reasoning text when the provider surfaces one (#27②, dogfood T1
   * Stage 2): runLoop writes it onto the terminal assistant message. Undefined
   * on the non-reasoning path — additive.
   */
  reasoning?: string;
  /**
   * Anthropic thinking-block signature (S4b, design §5.1/§5.2): must round-trip
   * verbatim in tool loops. runLoop writes it onto the terminal assistant
   * message next to `reasoning`; messagesToPayload re-attaches it on the next
   * request. Undefined everywhere else — additive.
   */
  reasoningSignature?: string;
  /**
   * S4b（task 08-25 design §4.2）：usage 从 seam 返回透出——S4a 校准环
   * （loop.ts updateCalibrationRatio）的生产激活开关；此前 seam 类型有字段但
   * generate() 映射时丢弃。无 usage 的 provider 照旧 undefined（零行为变化）。
   */
  usage?: GenerateTextUsage;
  /**
   * 09-12 子2 fallback chains（design §7.2）：实际服务本响应的模型（网关环成功注记——
   * 解析真实身份，auto-pick 时非 {default,default} 哨兵）。只在档位配了链（回退机械
   * 运行过）时携带；runLoop 据此盖 SessionMessage.generatedBy（终态标注实际模型）。
   */
  modelRef?: { keyId: string; modelId: string };
  /** 仅发生过回退时携带（二态——≥1 条逐家失败记录）。 */
  fallbackTrace?: Array<{ keyId: string; modelId: string; reason: string }>;
}

export interface GenerateTextRequest {
  ref: { keyId: string; modelId: string };
  request: {
    model: string;
    messages: unknown[];
    temperature?: number;
    maxTokens?: number;
    /** S4b：档位思考策略透传（thinkingControlSchema 同形；undefined 不占位）。 */
    thinking?: ThinkingControl;
    /** dogfood R2 #7：派发车道透传（undefined = dialogue 语义，不占位）。 */
    lane?: GenerationLane;
    /** 09-12 agy provider：会话键透传（undefined = 单发冷路径，不占位）。 */
    sessionKey?: string;
    /** 09-12 usage-panel：任务档位/流程标签透传（undefined = 未标注；'' 已在拼装侧归一）。 */
    taskType?: string;
    /** C3.1 计量台账：会话 id 三跳第二跳（undefined = 调用方未标注；'' 已在拼装侧归一）。 */
    sessionId?: string;
    /**
     * MR-3 D5（root original-scope correction）：显式逻辑调用身份（zod additive
     * request.invocation 的手拼 body 镜像）。undefined = 未声明（ad-hoc 独立调用）；
     * 空键已在拼装侧归一为缺席。
     */
    invocation?: { invocationKey: string; attempt?: number };
    /** C 批（09-12 稳定化 / C3.4）：prompt-cache 断点开关透传（undefined = 缺省零行为，不占位）。 */
    cacheControl?: boolean;
    /** Wave 18C：静态前缀提示块，仅 Anthropic 协议序列化层消费，messages[0].content 始终保持纯 string。 */
    stablePrefixes?: readonly StablePrefixBlockInput[];
    tools?: unknown[];
  };
  /**
   * 09-12 子2 fallback chains：wire 载荷第三面（generateTextPayloadSchema.fallbacks 的
   * 手拼 body 镜像——agent 缝 `as any` 直调豁免 zod parse，靠装配测试钉到达）。空链不
   * 占位（二态纪律）。
   */
  fallbacks?: GenerateFallbackEntry[];
}

/**
 * Incremental streaming chunk (dogfood T1 #50 / #27②). Structurally identical
 * to model-protocols' `GenerationDelta` — the agent package stays
 * provider-agnostic (the seam is injected, no @orison/model-protocols
 * dependency), so the shape is declared locally here.
 */
export interface GenerationDelta {
  type: 'text' | 'reasoning' | 'tool';
  delta: string;
  /** `tool` 通道：调用首块携带的工具名（R2 #30 UI「正在准备工具调用」指示源）。 */
  toolName?: string;
}

/**
 * Optional callbacks on the generate seam (dogfood T1 Stage 1). The presence of
 * `onDelta` selects the streaming path at the shell dispatch point; callers
 * that omit it stay on the non-streaming path unchanged.
 */
export interface GenerateTextCallbacks {
  onDelta?: (d: GenerationDelta) => void;
  /**
   * 09-12 子2 fallback chains（design §7）：模型切换回调透传面——与 onDelta 同一
   * callbacks 对象，shell 分派点（agentIpc generateTextImpl）转交两网关 handler 的
   * onFallback 参数。未传 = 网关 logger.warn 兜底可见。
   */
  onFallback?: (event: ModelFallbackSwitch) => void;
}

/**
 * Usage counters surfaced by the protocol layer on the terminal frame. TYPE
 * SEAM ONLY for now — zero agent-side consumption (the C3.1 metering
 * interface position; not wired in this task).
 *
 * thinkingTokens / cacheReadTokens (09-12 agy provider): mirror of
 * generationUsageSchema's additive fields — the Antigravity CLI driver is
 * their first producer (same names, same semantics, no second vocabulary).
 */
export interface GenerateTextUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
}

export type GenerateTextFn = (
  body: GenerateTextRequest,
  abort: AbortSignal,
  callbacks?: GenerateTextCallbacks,
) => Promise<{
  text?: string;
  content?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string; thoughtSignature?: string }>;
  finishReason?: string;
  /** Aggregated reasoning text when the provider surfaces one (#27②). */
  reasoning?: string;
  /** Anthropic thinking-block signature (S4b B block, design §5.1) — round-trips verbatim. */
  reasoningSignature?: string;
  usage?: GenerateTextUsage;
  /** 09-12 子2 fallback chains：实际服务模型（网关环成功注记；无链路径缺席）。 */
  modelRef?: { keyId: string; modelId: string };
  fallbackTrace?: Array<{ keyId: string; modelId: string; reason: string }>;
}>;

let _generateText: GenerateTextFn | undefined;

export function setGenerateTextFn(fn: GenerateTextFn) {
  _generateText = fn;
}

/**
 * 测试缝：复位 generateText 注入 seam（C3.1 复核 CR-10——装了 seam 的测试文件 afterAll
 * 复位，防模块级单例跨文件泄漏到断言「未初始化」态的用例；mirror bridgeExecutor
 * __clearBridgeSeamsForTest 形态）。复位后 generate() 走既有 not-initialized 守卫。
 */
export function __clearGenerateTextSeamForTest(): void {
  _generateText = undefined;
}

/**
 * 带图 user 消息的 content parts 组装（task 09-01 B 波 R2.3 / dogfood #45，纯函数
 * 测试锚点）。首位恒为 text part（正文含指针块文本），其后逐图一枚 image part。
 *
 * 线上是**指针形态**（path 项目相对 + b64hash 指纹）而非 b64：agent 是纯编排层
 * 零 FS（ADR-2），指针→字节的读盘/归一/vision 路由/转述统一收在 shell generate 缝
 *（design §2.3，B3 的 resolveImageParts 按 {path, b64hash} 改写为 b64 或转述文本）。
 *
 * CR-001 决议 b（BMad CR 2026-09-01）：线上 part 形态**钉死**
 * `{ type:'image', image: { path, b64hash, projectPath? } }`——projectPath（指针所在
 * 项目根，session.projectPath 透传）有则带，shell 据它精确定位读盘根；无字段的旧
 * 消息 part 形态与既有逐字节一致（键缺席非 undefined——条件展开，ABSENT 语义）。
 * shell 侧（agentImageParts）与 agent 侧同形态消费，勿改字段名。
 */
export function buildImagesParts(
  content: string,
  images: SessionImagePointer[],
): Array<
  | { type: 'text'; text: string }
  | { type: 'image'; image: { path: string; b64hash: string; projectPath?: string } }
> {
  return [
    { type: 'text' as const, text: content },
    ...images.map((img) => ({
      type: 'image' as const,
      image: {
        path: img.path,
        b64hash: img.b64hash,
        ...(img.projectPath ? { projectPath: img.projectPath } : {}),
      },
    })),
  ];
}

function normalizeThoughtSignature(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export function messagesToPayload(
  messages: SessionMessage[],
  system: string,
  tools: ToolDefinition[],
  cacheConfig?: CacheConfig,
  sessionId?: string,
) {
  // NOTE: explicit prompt-cache breakpoints (Anthropic cache_control) are wired
  // at the request level (GenerateOptions.cacheControl → buildAnthropicBody,
  // 09-12 稳定化 C 批/C3.4)——cacheConfig 在此只承载下方 pinned/summary 两个注入载荷。
  const formatted: unknown[] = [
    {
      role: CANONICAL_ROLE_TABLE.system,
      content: system,
    },
  ];

  // Inject pinned context as a stable prefix (prompt-cache friendly position)
  if (cacheConfig?.pinnedContent) {
    formatted.push({
      role: 'user',
      content: `[Pinned Context]\n${cacheConfig.pinnedContent}`,
    });
    formatted.push({
      role: 'assistant',
      content: 'Acknowledged.',
    });
  }

  // Inject compacted summary of earlier conversation
  if (cacheConfig?.compactedSummary) {
    formatted.push({
      role: 'user',
      content: `<history_summary readonly="true">\n${cacheConfig.compactedSummary}\n</history_summary>`,
    });
    formatted.push({
      role: 'assistant',
      content: 'Understood. I will continue based on the context above.',
    });
  }

  // dogfood R2 findings #4（B 层·组货防御）：悬空 toolCall 兜底 stub。病灶：盘上存在
  // assistant(toolCalls) 而历史中无对应 tool 结果（loop abort 窗遗留的会话疤 / 崩溃窗等其他病源）
  // 时，该会话后续每条请求都在 ai-sdk 客户端校验点炸 AI_MissingToolResultsError——硬失败（流式
  // 回落非流式同炸），请求不出门，会话不可用。三遍扫描：第一遍收集声明集（assistant toolCalls，
  // CR-39②）+ 按消息位置登记声明/结果索引；第二遍一对一配对（CR-39①——每个 tool result 配
  // 「它之前最近的一条」同 id 声明，同 toolCallId 出现在两条 assistant 时靠后的吃真结果、靠前的
  // 由 stub 兜底）；第三遍组货——每条带 toolCalls 的 assistant 消息发出后，对其**未配对**的 call
  // id **紧后**插入 role:'tool' stub（OpenAI 线格式要求 tool 结果跟在 tool_call 消息后；stub 形态
  // 与下方 tool 分支逐字段一致，OpenAI/Anthropic 双协议切换层同读），孤儿 tool result（无任何
  // assistant 声明过该 id——声明被压缩/改写丢）从 wire 过滤（CR-39②——无 tool_call 前值的 tool
  // 消息厂商必 400），空/缺 id 的损坏记录跳过（CR-39③——stub 出 toolCallId:undefined 是垃圾帧）。
  // ⚠️ 只补出站 payload，不动盘上历史（真实记录不篡改）；上方 pinned/compacted 前言注入区不涉及
  // （无 toolCalls 语义）。正常配对零影响（全配对 → 零 stub、真结果照发）。
  const declaredToolCallIds = new Set<string>();
  const declarationIndexById = new Map<string, number[]>();
  const resultIndexById = new Map<string, number[]>();
  const indexById = (map: Map<string, number[]>, id: string, messageIndex: number) => {
    const list = map.get(id);
    if (list) list.push(messageIndex);
    else map.set(id, [messageIndex]);
  };
  messages.forEach((m, i) => {
    if (m.role === 'assistant') {
      for (const tc of m.toolCalls ?? []) {
        if (typeof tc.id !== 'string' || tc.id === '') continue; // ③：损坏记录不参与声明/配对
        declaredToolCallIds.add(tc.id);
        indexById(declarationIndexById, tc.id, i);
      }
    } else if (m.role === 'tool') {
      for (const tr of m.toolResults ?? []) {
        if (typeof tr.toolCallId !== 'string' || tr.toolCallId === '') continue; // ③
        indexById(resultIndexById, tr.toolCallId, i);
      }
    }
  });
  const pairedDeclarations = new Set<string>(); // key: `${toolCallId}@${messageIndex}`
  for (const [id, resultPositions] of resultIndexById) {
    const declarations = declarationIndexById.get(id) ?? [];
    let di = 0;
    for (const rp of resultPositions) {
      while (di + 1 < declarations.length && declarations[di + 1]! < rp) di += 1;
      if (di < declarations.length && declarations[di]! < rp) {
        pairedDeclarations.add(`${id}@${declarations[di]}`);
        di += 1;
      }
      // else：该结果无前置声明（孤儿）——组货时按声明集过滤（②），不在此消费。
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === 'assistant') {
      formatted.push({
        role: 'assistant',
        content: m.content,
        ...(m.toolCalls?.length && {
          toolCalls: m.toolCalls.map((tc) => {
            const thoughtSignature = normalizeThoughtSignature(
              (tc as { thoughtSignature?: unknown }).thoughtSignature,
            );
            return {
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
              ...(thoughtSignature ? { thoughtSignature } : {}),
            };
          }),
        }),
        ...(m.reasoning !== undefined && m.reasoning !== ''
          ? { reasoning_content: m.reasoning }
          : {}),
        ...(m.reasoningSignature ? { reasoningSignature: m.reasoningSignature } : {}),
      });
      // findings #4：悬空 toolCall → 紧后合成中断 stub（仅出站 payload，盘上历史不动）。
      // CR-39 加固：只对**未配对**且 id 非空的声明补 stub。
      for (const tc of m.toolCalls ?? []) {
        if (typeof tc.id !== 'string' || tc.id === '') continue; // ③
        if (pairedDeclarations.has(`${tc.id}@${i}`)) continue;
        console.debug(
          '[ipc-provider] dangling toolCall stub injected (wire fiction — no result on disk) session=%s toolCallId=%s',
          sessionId ?? 'unknown',
          tc.id,
        );
        formatted.push({
          role: 'tool',
          toolCallId: tc.id,
          toolName: tc.name,
          content: 'Tool call interrupted — no result was recorded.',
        });
      }
    } else if (m.role === 'tool' && m.toolResults?.length) {
      const turnVisualBlocks: string[] = [];
      const turnInlineImages: SessionInlineImage[] = [];
      for (const tr of m.toolResults) {
        if (
          typeof tr.toolCallId !== 'string' ||
          tr.toolCallId === '' ||
          !declaredToolCallIds.has(tr.toolCallId)
        )
          continue;
        formatted.push({
          role: 'tool',
          toolCallId: tr.toolCallId,
          toolName: tr.toolName,
          content: tr.output,
        });
        const rawEvidence = tr.canonicalVisualEvidence ?? tr.metadata?.canonicalVisualEvidence;
        if (rawEvidence !== undefined) {
          const sanitized = normalizeCanonicalVisualEvidence(rawEvidence);
          if (sanitized && sanitized.mode !== 'disabled') {
            const anchorText = formatCanonicalVisualEvidenceTextBlock(sanitized, 'brief');
            if (anchorText) turnVisualBlocks.push(anchorText);
            if (sanitized.mode === 'multimodal') {
              turnInlineImages.push(...buildVisualEvidenceInlineImages(sanitized));
            }
          }
        }
      }
      const { kept: boundedToolImages } = clampSessionInlineImages(turnInlineImages);
      const combinedToolText = turnVisualBlocks.join('\n\n').trim();
      if (boundedToolImages.length > 0) {
        const parts: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; image: { b64Json: string; mimeType: SessionInlineImage['mimeType'] } }
        > = [];
        if (combinedToolText.length > 0) {
          parts.push({ type: 'text', text: combinedToolText });
        }
        for (const img of boundedToolImages) {
          parts.push({
            type: 'image',
            image: { b64Json: img.b64Json, mimeType: img.mimeType },
          });
        }
        formatted.push({ role: 'user', content: parts });
      } else if (combinedToolText.length > 0) {
        formatted.push({ role: 'user', content: combinedToolText });
      }
    } else if (m.role === 'tool') {
      // Skip tool messages without results
    } else if (
      m.role === 'user' &&
      ((m.images && m.images.length > 0) || (m.inlineImages && m.inlineImages.length > 0))
    ) {
      const baseParts: Array<
        | { type: 'text'; text: string }
        | {
            type: 'image';
            image:
              | { path: string; b64hash: string; projectPath?: string }
              | { b64Json: string; mimeType: SessionInlineImage['mimeType'] };
          }
      > =
        m.images && m.images.length > 0
          ? buildImagesParts(m.content, m.images)
          : m.content.length > 0
            ? [{ type: 'text' as const, text: m.content }]
            : [];
      if (m.inlineImages && m.inlineImages.length > 0) {
        const { kept } = clampSessionInlineImages(m.inlineImages);
        for (const inlineImg of kept) {
          baseParts.push({
            type: 'image' as const,
            image: { b64Json: inlineImg.b64Json, mimeType: inlineImg.mimeType },
          });
        }
      }
      formatted.push({
        role: 'user',
        content:
          baseParts.length > 0 && (baseParts.length > 1 || baseParts[0].type === 'image')
            ? baseParts
            : m.content,
      });
    } else {
      formatted.push({ role: normalizeCanonicalRole(m.role), content: m.content });
    }
  }

  const toolDefs = tools.map((t) => {
    const schema = toolInputJsonSchema(t.parameters);
    return {
      type: 'function' as const,
      function: {
        name: t.id,
        description: t.description,
        parameters: schema,
      },
    };
  });

  return { messages: formatted, tools: toolDefs.length > 0 ? toolDefs : undefined };
}

export async function generate(
  messages: SessionMessage[],
  system: string,
  tools: ToolDefinition[],
  abortSignal: AbortSignal,
  opts: GenerateOptions = {},
  cacheConfig?: CacheConfig,
): Promise<GenerateResult> {
  if (!_generateText) {
    throw new Error('generateText not initialized — call setGenerateTextFn first');
  }

  const payload = messagesToPayload(messages, system, tools, cacheConfig, opts.sessionId);
  const resolvedStablePrefixes =
    opts.cacheControl === true
      ? resolveEffectiveStablePrefixes(opts.stablePrefixScope, opts.stablePrefixes)
      : [];
  const profile = resolveExecutionProfile({
    maxRounds: opts.maxRounds,
    toolsCount: payload.tools?.length ?? 0,
  });

  const body: GenerateTextRequest = {
    ref: opts.modelRef ?? { keyId: 'default', modelId: 'default' },
    request: {
      model: opts.modelRef?.modelId ?? 'default',
      messages: payload.messages,
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      thinking: opts.thinking,
      lane: opts.lane,
      sessionKey: opts.sessionKey || undefined,
      taskType: opts.taskType || undefined,
      sessionId: opts.sessionId?.trim() || undefined,
      ...(opts.invocation !== undefined && opts.invocation.key.trim().length > 0
        ? {
            invocation: {
              invocationKey: opts.invocation.key.trim(),
              ...(opts.invocation.attempt !== undefined
                ? { attempt: opts.invocation.attempt }
                : {}),
            },
          }
        : {}),
      cacheControl: opts.cacheControl === true ? true : undefined,
      ...(resolvedStablePrefixes.length > 0
        ? { stablePrefixes: resolvedStablePrefixes.slice(0, ANTHROPIC_MAX_CACHE_BREAKPOINTS) }
        : {}),
      tools: profile.allowTools ? payload.tools : undefined,
    },
    ...(opts.fallbacks?.length ? { fallbacks: opts.fallbacks } : {}),
  };

  const callbacks =
    opts.onDelta || opts.onFallback
      ? {
          ...(opts.onDelta ? { onDelta: opts.onDelta } : {}),
          ...(opts.onFallback ? { onFallback: opts.onFallback } : {}),
        }
      : undefined;

  const data = callbacks
    ? await _generateText(body, abortSignal, callbacks)
    : await _generateText(body, abortSignal);

  const schemaByTool = payload.tools
    ? new Map(payload.tools.map((td) => [td.function.name, td.function.parameters]))
    : undefined;
  const toolCalls: Array<ToolCall & { thoughtSignature?: string }> | undefined =
    data.toolCalls?.map((tc) => {
      const schema = schemaByTool?.get(tc.name);
      let argumentsStr = tc.arguments;
      if (schema !== undefined && typeof argumentsStr === 'string') {
        try {
          const parsed: unknown = JSON.parse(argumentsStr);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const coerced = coerceToolArgumentsByJsonSchema(
              parsed as Record<string, unknown>,
              schema,
            );
            if (coerced !== parsed) argumentsStr = JSON.stringify(coerced);
          }
        } catch {
          // Leave malformed raw string for downstream gateway/arguments fallback parser.
        }
      }
      const thoughtSignature = normalizeThoughtSignature(
        (tc as { thoughtSignature?: unknown }).thoughtSignature,
      );
      return {
        id: tc.id,
        name: tc.name,
        arguments: argumentsStr,
        ...(thoughtSignature ? { thoughtSignature } : {}),
      };
    });

  return {
    content: data.text ?? ('content' in data ? data.content : undefined) ?? '',
    toolCalls,
    finishReason: data.finishReason ?? 'stop',
    reasoning: data.reasoning,
    reasoningSignature: data.reasoningSignature,
    usage: data.usage,
    modelRef: 'modelRef' in data ? data.modelRef : undefined,
    fallbackTrace: 'fallbackTrace' in data ? data.fallbackTrace : undefined,
  };
}

/**
 * Unified single-route oneshot helper: eliminates `oneshot` / `child` transport splitting
 * by routing through `generate()` with `maxRounds: 1, tools: []`.
 */
export function generateOneShot(
  messages: SessionMessage[],
  system: string,
  abortSignal: AbortSignal,
  opts: Omit<GenerateOptions, 'maxRounds'> = {},
  cacheConfig?: CacheConfig,
): Promise<GenerateResult> {
  return generate(
    messages,
    system,
    [],
    abortSignal,
    { ...opts, maxRounds: ONE_SHOT_EXECUTION_PROFILE.maxRounds },
    cacheConfig,
  );
}

export {
  ANTHROPIC_MAX_CACHE_BREAKPOINTS,
  DEFAULT_STABLE_PREFIX_MIN_CHARS,
  type StablePrefixBlockInput,
  type StablePrefixCategory,
};

export interface AnthropicCacheControl {
  readonly type: 'ephemeral';
}

export interface RegisteredStablePrefixBlock {
  readonly id: string;
  readonly content: string;
  readonly category: StablePrefixCategory;
  readonly priority: number;
  readonly charLength: number;
  readonly minChars: number;
  readonly forceCache: boolean;
  readonly order: number;
}

export interface AnthropicTextContentBlock {
  readonly type: 'text';
  readonly text: string;
  readonly cache_control?: AnthropicCacheControl;
}

export interface StablePrefixPlanResult {
  readonly blocks: AnthropicTextContentBlock[];
  readonly breakpointIds: string[];
  readonly totalBreakpoints: number;
  readonly maxBreakpoints: number;
  readonly evictedIds: string[];
}

const CATEGORY_DEFAULT_PRIORITY: Record<StablePrefixCategory, number> = {
  system_core: 100,
  world_protocol: 90,
  methodology: 80,
  skill: 70,
  pinned_context: 60,
  history_summary: 50,
  custom: 40,
};

const stablePrefixRegistries = new Map<string, Map<string, RegisteredStablePrefixBlock>>();
let stablePrefixOrderSeq = 0;

function normalizeStablePrefixBlock(
  input: StablePrefixBlockInput,
  existingOrder?: number,
): RegisteredStablePrefixBlock {
  const id = input.id.trim();
  if (!id) {
    throw new Error('registerStablePrefix: block id must be non-empty');
  }
  const category: StablePrefixCategory = input.category ?? 'custom';
  const priority =
    typeof input.priority === 'number' && Number.isFinite(input.priority)
      ? input.priority
      : CATEGORY_DEFAULT_PRIORITY[category];
  const minChars =
    typeof input.minChars === 'number' && Number.isFinite(input.minChars) && input.minChars >= 0
      ? Math.trunc(input.minChars)
      : DEFAULT_STABLE_PREFIX_MIN_CHARS;
  const order = existingOrder !== undefined ? existingOrder : (stablePrefixOrderSeq += 1);
  return {
    id,
    content: input.content,
    category,
    priority,
    charLength: input.content.length,
    minChars,
    forceCache: input.forceCache === true,
    order,
  };
}

/**
 * Registers or updates a long-lived static prefix block (skill / methodology / world protocol / core system)
 * so Anthropic ephemeral cache breakpoints protect high-value static prefixes without exceeding the 4-block cap.
 */
export function registerStablePrefix(
  block: StablePrefixBlockInput,
  scopeKey = 'default',
): RegisteredStablePrefixBlock {
  const key = scopeKey.trim() || 'default';
  let map = stablePrefixRegistries.get(key);
  if (!map) {
    map = new Map();
    stablePrefixRegistries.set(key, map);
  }
  const existing = map.get(block.id.trim());
  const normalized = normalizeStablePrefixBlock(block, existing?.order);
  map.set(normalized.id, normalized);
  return normalized;
}

export function unregisterStablePrefix(id: string, scopeKey = 'default'): boolean {
  const key = scopeKey.trim() || 'default';
  const map = stablePrefixRegistries.get(key);
  if (!map) return false;
  const deleted = map.delete(id.trim());
  if (map.size === 0) stablePrefixRegistries.delete(key);
  return deleted;
}

export function listStablePrefixes(scopeKey = 'default'): RegisteredStablePrefixBlock[] {
  const key = scopeKey.trim() || 'default';
  const map = stablePrefixRegistries.get(key);
  if (!map) return [];
  return [...map.values()].sort((a, b) => a.order - b.order);
}

export function clearStablePrefixes(scopeKey?: string): void {
  if (scopeKey === undefined) {
    stablePrefixRegistries.clear();
    return;
  }
  stablePrefixRegistries.delete(scopeKey.trim() || 'default');
}

/**
 * Resolves the merged ordered list of registered + inline stable prefix hints
 * without mutating `messages[0].content` (keeps wire messages 100% `generationMessageSchema`-compliant).
 */
export function resolveEffectiveStablePrefixes(
  scopeKey?: string,
  extraPrefixes?: readonly StablePrefixBlockInput[],
): StablePrefixBlockInput[] {
  const registered = scopeKey !== undefined ? listStablePrefixes(scopeKey) : [];
  const merged = new Map<string, StablePrefixBlockInput>();
  for (const item of registered) {
    merged.set(item.id, {
      id: item.id,
      content: item.content,
      category: item.category,
      priority: item.priority,
      minChars: item.minChars,
      forceCache: item.forceCache,
    });
  }
  for (const extra of extraPrefixes ?? []) {
    const id = extra.id.trim();
    if (!id || !extra.content.trim()) continue;
    merged.set(id, { ...extra, id });
  }
  return [...merged.values()];
}

/**
 * Deterministically assigns Anthropic `cache_control: { type: 'ephemeral' }` across static prefix blocks.
 * Strictly enforces the Anthropic <= 4 cache breakpoint hard cap, prioritizing higher-priority and
 * longer static blocks first while preserving original block order for maximum prefix cache hit rate.
 */
export function allocateAnthropicCacheBreakpoints(
  blocks: readonly StablePrefixBlockInput[],
  opts?: {
    readonly maxBreakpoints?: number;
    readonly reservedBreakpoints?: number;
    readonly defaultMinChars?: number;
  },
): StablePrefixPlanResult {
  const requestedCap =
    typeof opts?.maxBreakpoints === 'number' && Number.isFinite(opts.maxBreakpoints)
      ? Math.trunc(opts.maxBreakpoints)
      : ANTHROPIC_MAX_CACHE_BREAKPOINTS;
  const hardCap = Math.max(0, Math.min(requestedCap, ANTHROPIC_MAX_CACHE_BREAKPOINTS));
  const reserved =
    typeof opts?.reservedBreakpoints === 'number' && Number.isFinite(opts.reservedBreakpoints)
      ? Math.max(0, Math.trunc(opts.reservedBreakpoints))
      : 0;
  const budget = Math.max(0, hardCap - reserved);
  const defaultMinChars =
    typeof opts?.defaultMinChars === 'number' && Number.isFinite(opts.defaultMinChars)
      ? Math.max(0, Math.trunc(opts.defaultMinChars))
      : DEFAULT_STABLE_PREFIX_MIN_CHARS;

  const normalized = blocks
    .filter((b) => typeof b.content === 'string' && b.content.trim().length > 0)
    .map((b, idx) =>
      normalizeStablePrefixBlock(
        {
          ...b,
          minChars: b.minChars ?? defaultMinChars,
        },
        idx,
      ),
    );

  const eligible = normalized.filter((b) => b.forceCache || b.charLength >= b.minChars);

  // Deterministic ranking: priority desc -> charLength desc -> registration order asc -> id asc
  const ranked = [...eligible].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (b.charLength !== a.charLength) return b.charLength - a.charLength;
    if (a.order !== b.order) return a.order - b.order;
    return a.id.localeCompare(b.id);
  });

  const selectedIds = new Set(ranked.slice(0, budget).map((b) => b.id));
  const evictedIds = ranked.slice(budget).map((b) => b.id);

  const outputBlocks: AnthropicTextContentBlock[] = normalized.map((b) =>
    selectedIds.has(b.id)
      ? {
          type: 'text',
          text: b.content,
          cache_control: { type: 'ephemeral' },
        }
      : {
          type: 'text',
          text: b.content,
        },
  );

  const breakpointIds = normalized.filter((b) => selectedIds.has(b.id)).map((b) => b.id);

  return {
    blocks: outputBlocks,
    breakpointIds,
    totalBreakpoints: breakpointIds.length,
    maxBreakpoints: hardCap,
    evictedIds,
  };
}

function countExistingCacheBreakpoints(messages: readonly unknown[]): number {
  let count = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const rec = msg as { cache_control?: unknown; content?: unknown };
    if (rec.cache_control !== undefined) count += 1;
    if (Array.isArray(rec.content)) {
      for (const part of rec.content) {
        if (
          part &&
          typeof part === 'object' &&
          (part as { cache_control?: unknown }).cache_control !== undefined
        ) {
          count += 1;
        }
      }
    }
  }
  return count;
}

/**
 * Applies registered + extra stable prefix blocks onto an Anthropic-only payload,
 * counting pre-existing `cache_control` markers across `tools`, `messages`, and
 * `reservedBreakpoints` so total breakpoints strictly stay <= 4.
 *
 * NOTE: Never use on cross-protocol wire messages before protocol dispatch;
 * protocol-specific serialization is performed in `unifiedSseDriver.ts` and `piTextCarrier.ts`.
 */
export function applyAnthropicCacheBreakpointsToPayload(
  messages: readonly unknown[],
  opts?: {
    readonly scopeKey?: string;
    readonly extraPrefixes?: readonly StablePrefixBlockInput[];
    readonly tools?: readonly unknown[];
    readonly reservedBreakpoints?: number;
    readonly maxBreakpoints?: number;
  },
): {
  readonly messages: unknown[];
  readonly totalBreakpoints: number;
  readonly breakpointIds: string[];
} {
  const registered = opts?.scopeKey !== undefined ? listStablePrefixes(opts.scopeKey) : [];
  const combinedMap = new Map<string, StablePrefixBlockInput>();
  for (const item of registered) {
    combinedMap.set(item.id, item);
  }
  for (const extra of opts?.extraPrefixes ?? []) {
    if (extra.id.trim()) combinedMap.set(extra.id.trim(), extra);
  }

  const nextMessages = [...messages];
  const sysIndex = nextMessages.findIndex(
    (m) =>
      m !== null &&
      typeof m === 'object' &&
      (m as { role?: unknown }).role === CANONICAL_ROLE_TABLE.system,
  );
  const existingOutsideSystem =
    countExistingCacheBreakpoints(nextMessages.filter((_, idx) => idx !== sysIndex)) +
    countExistingCacheBreakpoints(opts?.tools ?? []) +
    Math.max(0, Math.trunc(opts?.reservedBreakpoints ?? 0));

  const sysMsg =
    sysIndex >= 0 ? (nextMessages[sysIndex] as { role: string; content: unknown }) : undefined;
  const sysText = typeof sysMsg?.content === 'string' ? sysMsg.content : '';
  const allBlocks: StablePrefixBlockInput[] = [];
  if (sysText.trim().length > 0 && !combinedMap.has('__system_prompt__')) {
    allBlocks.push({
      id: '__system_prompt__',
      content: sysText,
      category: 'system_core',
      priority: CATEGORY_DEFAULT_PRIORITY.system_core,
      minChars: DEFAULT_STABLE_PREFIX_MIN_CHARS,
    });
  }
  for (const block of combinedMap.values()) {
    allBlocks.push(block);
  }

  if (allBlocks.length === 0) {
    return {
      messages: nextMessages,
      totalBreakpoints: existingOutsideSystem,
      breakpointIds: [],
    };
  }

  const plan = allocateAnthropicCacheBreakpoints(allBlocks, {
    maxBreakpoints: opts?.maxBreakpoints ?? ANTHROPIC_MAX_CACHE_BREAKPOINTS,
    reservedBreakpoints: existingOutsideSystem,
  });

  if (sysIndex >= 0) {
    nextMessages[sysIndex] = {
      role: CANONICAL_ROLE_TABLE.system,
      content: plan.blocks,
    };
  } else {
    nextMessages.unshift({
      role: CANONICAL_ROLE_TABLE.system,
      content: plan.blocks,
    });
  }

  return {
    messages: nextMessages,
    totalBreakpoints: existingOutsideSystem + plan.totalBreakpoints,
    breakpointIds: plan.breakpointIds,
  };
}
