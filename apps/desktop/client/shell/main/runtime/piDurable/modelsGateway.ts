import { PI_BACKGROUND_PROVIDER_SUFFIX, realKeyIdOf } from './providerIdentity';
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
} from '@earendil-works/pi-ai';
import type {
  AssistantMessage,
  AnyModel,
  AssistantMessageDiagnostic,
  AssistantMessageEventStream,
  ImageContent,
  Message,
  Model,
  MutableModels,
  Provider,
  SimpleStreamOptions,
  StopReason,
  SystemMessage,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
  ToolResultMessage,
  Usage,
} from '@earendil-works/pi-ai';
import { coerceToolArgumentsByJsonSchema } from '@closure/shared-contracts/agent-tools';
import type {
  GenerateFallbackEntry,
  GenerateTextPayload,
  GenerationUsage,
  ModelRef,
  ModelProtocol,
  GenerationPart,
  ModelFallbackSwitchEvent,
  TextGenerationRequest,
  TextGenerationResponse,
  ThinkingControl,
  PiNativeGenerationControls,
} from '@closure/shared-contracts';
import type { GenerationDelta } from '@closure/model-protocols';
import { createHash } from 'node:crypto';
import { handleGenerateText, handleGenerateTextStream } from '../../ipc/modelGatewayIpc';
import { imageContentToGenerationPart } from './nativeGenerationTransport';
import type { PiTextCarrierContext } from './piTextCarrier';
import { currentNativeCarrierPreparationContext } from './nativePreparationWitness';
import { markNativeGatewayModels } from './nativeGatewayModels';
import { EXTERNAL_MODELS } from '../cliBridge/externalModels';
import type { NativeExternalTurn } from '../cliBridge/nativeExternalTurn';
import {
  bindPlanModel,
  registerNativeChatgptPlan,
  type NativeChatgptPlanRegistration,
  type RegisteredChatgptPlan,
} from './chatgptPlanNative';
import {
  generateNativeChatgptPlanAttempt,
  NativeChatgptPlanAttemptError,
} from './chatgptPlanCarrier';

// ── MR-3 D2：生产 pi-ai provider 适配层（dialogue/child/card 唯一模型面）──
//
// 本模块把 pi-durable Harness 的模型调用（generation/summary/retry/deferred poll，经
// D1 wrapModelsForAdmission 的 D-PORT-01 准入后）桥接到 shell 既有 ModelGateway
// （handleGenerateTextStream/handleGenerateText）。凭据/密钥/协议实现全部留在 shell
// gateway：provider 的 auth.resolve 恒报 configured（真实凭据由 gateway 的 resolveModel
// 在请求侧解析），pi-ai 层不接触任何 apiKey（module-boundaries：agent/renderer 永不收
// DB 或秘密；本文件也只在 shell main 内消费）。
//
// 每个业务 keyId 注册一个 pi-ai Provider（provider.id = keyId；Model.provider = keyId）
// ——pi-durable generation 以 `models.getModel(ref.provider, ref.modelId)` 查找，会话
// agent 的 ModelRef 与目录条目一一对应。后台车道（child/card）注册 `${keyId}::bg` 孪生
// provider：同一 keyId 的第二目录，在 gateway 调用前剥后缀，让请求走 `background`
// lane（240s 首事件窗 + 一次有界非流回退——既有 child 语义，dogfood R2 #7）；否则并发
// child 的长思考首事件会被 dialogue 60s 红线误杀。lane 是构造期属性（per model-ref），
// 不从消息内容/全局状态猜（D-PORT-01 禁猜身份原则的 lane 同款适用）。
//
// 已知 D2 边界（记录到 delivery，D3 全文本 consumer 迁移收口）：
// - ledger 逐请求标注（sessionKey/taskType/sessionId）没有 native per-request 通道，
//   落 NULL（既有 schema 对未标注 caller 的容忍态）；计费事实本身由 gateway callId
//   台账完整落账，不缺行。
// - fallback 信号经 AssistantMessage.diagnostics 附着在终帧上（`closure.fallback`），
//   由 dialogueHost 从 message_end 事件按会话精确投影 model_fallback——provider 共享
//   于并发会话，不能在 onFallback 回调里直接归因。
// - wire 仅有聚合 reasoning/reasoningSignature 单槽：多 thinking 块且签名互异时
//   不伪造合并签名（省略 → 协议层按既有规则跳过 thinking 回放，fail-honest）。

/** 后台孪生 provider 后缀（dialogueHost 剥离后转发 gateway）。 */
export { PI_BACKGROUND_PROVIDER_SUFFIX, realKeyIdOf } from './providerIdentity';

/** assignment-scoped fallback 后缀（`::fb<8hex>`；D2-I02 per-turn fallback 冻结）。 */
export const PI_FALLBACK_PROVIDER_SUFFIX = '::fb';

/**
 * MR-3 D5（root 修正 A5）：assignment-scoped 输出上限后缀（`::cap<8hex>`）。调用方
 * 输出 token 上限作为 assignment 一部分冻结进 provider 身份——同 keyId 不同上限不
 * 共享 provider（authority 行/目录条目按各自上限闭环）；物理派发读取
 * providerOutputCaps 里自己的 cap 上 wire。
 */
export const PI_OUTPUT_CAP_PROVIDER_SUFFIX = '::cap';

/** diagnostics 里 fallback 事件的 type 标（dialogueHost 投影 model_fallback 的锚）。 */
export const PI_FALLBACK_DIAGNOSTIC_TYPE = 'closure.fallback';

/**
 * diagnostics 里 wire usage 未知事件的 type 标（MR-6 R1 Contract B：研究预算镜 /
 * attempt 台账据此把缺失 wire usage 记 unknown，不把零投影当已知账）。
 */
export const PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE = 'closure.usage-unknown';

/**
 * 业务 keyId（剥全部 assignment 后缀 ::bg / ::fb<8hex> / ::cap<8hex> 后）。后缀按
 * resolveAssignmentProviderId 的叠序出现（bg → fb → cap，任意组合），故循环剥到
 * 不再匹配——单后缀历史输入的结果不变；组合后缀（如 `<key>::bg::cap<hex>`）此前
 * 会残留 `::bg`（D5 §5e.3 hard-limits 注册键 miss 的实源），现返回裸 keyId。
 */

/**
 * D2-I02：per-turn assignment provider 身份。同 keyId+lane 的不同 fallback 链得到
 * 不同 provider id——共享 laneFallbacks 的 last-writer-wins 泄漏（同项目并发会话互
 * 换链）由此消除：每条链的物理请求派发读取自己的冻结链。无链 = 基础 provider。
 * MR-3 D5（root 修正 A5）：调用方输出 token 上限同样冻结进身份（`::cap<8hex>`
 * 追加后缀）——不同上限的 assignment 各持各的 provider，物理派发按
 * providerOutputCaps 上 wire，不被共享目录 maxTokens 顶替。
 */
export function resolveAssignmentProviderId(
  keyId: string,
  background: boolean,
  fallbacks: readonly GenerateFallbackEntry[] | undefined,
  maxOutputTokens?: number | undefined,
  generation?: PiNativeGenerationControls,
): string {
  const base = background ? `${keyId}${PI_BACKGROUND_PROVIDER_SUFFIX}` : keyId;
  let id = base;
  if (fallbacks !== undefined && fallbacks.length > 0) {
    const chainHash = createHash('sha256')
      .update(JSON.stringify(fallbacks))
      .digest('hex')
      .slice(0, 8);
    id = `${id}${PI_FALLBACK_PROVIDER_SUFFIX}${chainHash}`;
  }
  if (maxOutputTokens !== undefined && Number.isInteger(maxOutputTokens) && maxOutputTokens > 0) {
    const capHash = createHash('sha256').update(String(maxOutputTokens)).digest('hex').slice(0, 8);
    id = `${id}${PI_OUTPUT_CAP_PROVIDER_SUFFIX}${capHash}`;
  }
  if (generation !== undefined) {
    const hash = createHash('sha256').update(JSON.stringify(generation)).digest('hex').slice(0, 16);
    id = `${id}::gen${hash}`;
  }
  return id;
}

// ── Transcript → wire 映射 ──

function systemContentText(content: SystemMessage['content']): string {
  if (typeof content === 'string') return content;
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function renderFoldedSystemText(
  contentParts: readonly string[],
  sections: ReadonlyMap<string, string>,
): string {
  const base = contentParts.join('\n\n');
  if (sections.size === 0) return base;
  const renderedSections = [...sections.entries()].map(
    ([name, value]) => `<section name="${name}">\n${value}\n</section>`,
  );
  return `${base}\n${renderedSections.join('\n')}`;
}

/** pi 系统/用户/助手/工具消息 → closure wire GenerationMessage[]（保序；pi.system 按 sections 键级替换折叠为单份最新系统提示）。 */
export function mapTranscriptToWire(
  messages: readonly Message[],
  options?: { preserveToolFacts?: true },
): {
  wireMessages: import('@closure/shared-contracts').CliGenerationMessage[];
  tools: Tool[];
  removedTools: ReadonlySet<string>;
} {
  const bodyMessages: import('@closure/shared-contracts').CliGenerationMessage[] = [];
  const systemContentParts: string[] = [];
  const systemSections = new Map<string, string>();
  const tools = new Map<string, Tool>();
  const removedTools = new Set<string>();
  for (const message of messages) {
    if (message.role === 'system') {
      // 按 @earendil-works/pi-ai SystemMessage 规范在 transcript 顺序重放：
      // - 非空 content 追加；
      // - sections 按键级覆盖，null 删除，undefined 忽略保原值；
      // - toolsRemoved/toolsAdded 按序折叠为请求时刻活跃工具集。
      const partText = systemContentText(message.content);
      if (partText.length > 0) systemContentParts.push(partText);
      if (message.sections !== undefined) {
        for (const [name, value] of Object.entries(message.sections)) {
          if (value === null) {
            systemSections.delete(name);
          } else if (typeof value === 'string') {
            systemSections.set(name, value);
          }
        }
      }
      if (message.toolsRemoved !== undefined) {
        for (const ref of message.toolsRemoved) {
          tools.delete(ref.name);
          removedTools.add(ref.name);
        }
      }
      if (message.toolsAdded !== undefined) {
        for (const tool of message.toolsAdded) {
          tools.set(tool.name, tool);
          removedTools.delete(tool.name);
        }
      }
      continue;
    }
    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        bodyMessages.push({ role: 'user', content: message.content });
        continue;
      }
      const parts: GenerationPart[] = message.content.map((part) =>
        part.type === 'text'
          ? { type: 'text' as const, text: part.text }
          : imageContentToGenerationPart(part as ImageContent),
      );
      if (parts.length === 0) continue;
      bodyMessages.push({ role: 'user', content: parts });
      continue;
    }
    if (message.role === 'assistant') {
      let text = '';
      let reasoning = '';
      const signatures = new Set<string>();
      const toolCalls: { id: string; name: string; arguments: string }[] = [];
      for (const part of message.content) {
        if (part.type === 'text') text += part.text;
        else if (part.type === 'thinking') {
          reasoning += (reasoning.length > 0 ? '\n\n' : '') + part.thinking;
          if (part.thinkingSignature !== undefined && part.thinkingSignature !== '')
            signatures.add(part.thinkingSignature);
        } else {
          toolCalls.push({
            id: part.id,
            name: part.name,
            arguments: JSON.stringify(part.arguments),
          });
        }
      }
      bodyMessages.push({
        role: 'assistant',
        content: text,
        ...(options?.preserveToolFacts
          ? {
              stopReason: message.stopReason,
              isError: message.stopReason === 'error' || message.stopReason === 'aborted',
              ...(message.diagnostics?.some((item) => item.type === 'closure.external-usage')
                ? {
                    metadata: message.diagnostics.find(
                      (item) => item.type === 'closure.external-usage',
                    )?.details,
                  }
                : {}),
            }
          : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
        // 单槽约束：仅当全部签名块共享一个非空签名时回传；互异时省略（不伪造合并）。
        ...(signatures.size === 1 ? { reasoningSignature: [...signatures][0] } : {}),
      });
      continue;
    }
    // toolResult：wire tool 角色仅文本；仅含非文本块（如图片）时保留 parts，避免纯文本结果
    // 与 content 重复序列化造成 2x+ 体积膨胀。
    const tool = message as ToolResultMessage;
    const content = tool.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    const hasNonTextParts = tool.content.some((part) => part.type !== 'text');
    bodyMessages.push({
      role: 'tool',
      toolCallId: tool.toolCallId,
      content,
      ...(options?.preserveToolFacts
        ? {
            isError: tool.isError,
            ...(tool.details !== undefined ? { metadata: tool.details } : {}),
            ...(hasNonTextParts ? { parts: structuredClone(tool.content) } : {}),
          }
        : {}),
    });
  }
  const foldedSystemText = renderFoldedSystemText(systemContentParts, systemSections);
  const wireMessages: import('@closure/shared-contracts').CliGenerationMessage[] =
    foldedSystemText.length > 0
      ? [{ role: 'system', content: foldedSystemText }, ...bodyMessages]
      : bodyMessages;
  return { wireMessages, tools: [...tools.values()], removedTools };
}

// ── wire 响应 → pi AssistantMessage ──

function zeroCost(): Usage['cost'] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function zeroUsage(): Usage {
  // pi 目录 cost 是估算不能结算（设计 §9）：真账在 shell gateway callId 台账；此处恒 0。
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zeroCost() };
}

function mapUsage(response: TextGenerationResponse): Usage {
  const usage = response.usage;
  if (usage === undefined) return zeroUsage();
  // Pi's transport requires numeric fields. Only finite values enter that
  // transport; the usage-unknown diagnostic below keeps this projection from
  // becoming a settled usage fact (including when a required value is absent).
  const finite = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0;
  const input = finite(usage.promptTokens);
  const output = finite(usage.completionTokens);
  return {
    input,
    output,
    cacheRead: finite(usage.cacheReadTokens),
    cacheWrite: finite(usage.cacheWriteTokens),
    ...(usage.thinkingTokens !== undefined &&
    Number.isFinite(usage.thinkingTokens) &&
    usage.thinkingTokens >= 0
      ? { reasoning: usage.thinkingTokens }
      : {}),
    totalTokens:
      usage.totalTokens === undefined ? finite(input + output) : finite(usage.totalTokens),
    cost: zeroCost(),
  };
}

/**
 * MR-6 R1 safety followup（Contract B）：wire usage 已知性判定——host 权威规则，非
 * provider 自报。**known** 当且仅当 usage 对象在场且 `promptTokens`/`completionTokens`
 * 均为有限数值（计费必需维度）。缺失可推导/可选维度不判 unknown：`totalTokens`
 * 缺失可由 input+output 推导、`cacheReadTokens`/`thinkingTokens` 缺失是可选记账
 * 维度；但**已出现**的任何字段为非有限数值（wire 腐败数据，注入缝可不经过 zod）
 * 即 unknown。未知时经 `closure.usage-unknown` diagnostic 附着在 AssistantMessage
 * 上；有限投影 mapUsage 照常并存（Pi Usage 数值面），两者不互斥——unknown 计价
 * 事实走 diagnostic，不抹掉、不归零。
 */
function wireUsageUnknownReason(response: TextGenerationResponse): string | undefined {
  const usage = response.usage;
  if (usage === undefined) return 'usage-absent';
  const requiredField = (name: 'promptTokens' | 'completionTokens'): string | undefined => {
    const value = usage[name];
    if (value === undefined || value === null) return `${name}-absent`;
    if (!Number.isFinite(value)) return `${name}-nonFinite`;
    if (value < 0) return `${name}-negative`;
    return undefined;
  };
  const promptReason = requiredField('promptTokens');
  if (promptReason !== undefined) return promptReason;
  const completionReason = requiredField('completionTokens');
  if (completionReason !== undefined) return completionReason;
  const optionalField = (
    name: 'totalTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'thinkingTokens',
  ): string | undefined => {
    const value = usage[name];
    return value !== undefined && value !== null && (!Number.isFinite(value) || value < 0)
      ? `${name}-invalid`
      : undefined;
  };
  return (
    optionalField('totalTokens') ??
    optionalField('cacheReadTokens') ??
    optionalField('cacheWriteTokens') ??
    optionalField('thinkingTokens')
  );
}

function mapStopReason(response: TextGenerationResponse): StopReason {
  const toolCalls = response.toolCalls ?? [];
  if (toolCalls.length > 0) return 'toolUse';
  switch (response.finishReason) {
    case 'length':
      return 'length';
    case 'stop':
      return 'stop';
    case 'content_filter':
      return 'error';
    default:
      return 'stop';
  }
}

function parseToolCallArguments(raw: string, callId: string): ToolCall['arguments'] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as ToolCall['arguments'];
    }
    return {};
  } catch {
    // 完整 wire 参数应恒为合法 JSON；畸形不猜执行（E-D12 严格 schema 语义在工具侧
    // 另有校验），此处保守空对象并经 errorMessage 透出真实故障。
    throw new Error(`tool call ${callId} arguments are not a JSON object`);
  }
}

function assistantMessageOf(
  model: Model<string>,
  response: TextGenerationResponse,
  thinkingLevel: SimpleStreamOptions['reasoning'],
): AssistantMessage {
  const content: (TextContent | ThinkingContent | ToolCall)[] = [];
  const reasoning = response.reasoning ?? '';
  if (reasoning.length > 0) {
    content.push({
      type: 'thinking',
      thinking: reasoning,
      ...(response.reasoningSignature !== undefined && response.reasoningSignature !== ''
        ? { thinkingSignature: response.reasoningSignature }
        : {}),
    });
  }
  if (response.text.length > 0) content.push({ type: 'text', text: response.text });
  for (const call of response.toolCalls ?? []) {
    content.push({
      type: 'toolCall',
      id: call.id,
      name: call.name,
      arguments: parseToolCallArguments(call.arguments, call.id),
    });
  }
  const stopReason = mapStopReason(response);
  const usageUnknownReason = wireUsageUnknownReason(response);
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    ...(response.model !== undefined && response.model !== model.id
      ? { responseModel: response.model }
      : {}),
    ...(thinkingLevel !== undefined
      ? { thinkingLevel: thinkingLevel as AssistantMessage['thinkingLevel'] }
      : {}),
    usage: mapUsage(response),
    // MR-6 R1 Contract B：wire usage 未知（缺失/非有限）→ diagnostic 携带 host 判定的
    // 精确原因；零投影 usage 仍在场（有限数值面），消费方按 diagnostic 区分「已知 0」
    // 与「未知被投影为 0」。
    ...(usageUnknownReason !== undefined
      ? {
          diagnostics: [
            {
              type: PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE,
              timestamp: Date.now(),
              details: {
                reason: usageUnknownReason,
                ...(response.usage === undefined
                  ? {}
                  : {
                      reportedUsage: Object.fromEntries(
                        Object.entries(response.usage).map(([key, value]) => [
                          key,
                          typeof value === 'number' && !Number.isFinite(value)
                            ? String(value)
                            : value,
                        ]),
                      ),
                    }),
                provider: model.provider,
                model: model.id,
              },
            },
          ],
        }
      : {}),
    stopReason,
    ...(stopReason === 'error'
      ? { errorMessage: `provider finish: ${response.finishReason ?? 'error'}` }
      : {}),
    timestamp: Date.now(),
  };
}

function coerceAssistantToolCallArguments(
  message: AssistantMessage,
  wireTools: TextGenerationRequest['tools'],
  contextTools?: readonly Tool[],
): AssistantMessage {
  if (
    (!wireTools?.length && !contextTools?.length) ||
    !message.content.some((block) => block.type === 'toolCall')
  ) {
    return message;
  }
  const schemaByTool = new Map<string, unknown>();
  for (const t of contextTools ?? []) {
    schemaByTool.set(t.name, t.parameters);
  }
  for (const td of wireTools ?? []) {
    schemaByTool.set(td.function.name, td.function.parameters);
  }
  for (const block of message.content) {
    if (block.type !== 'toolCall') continue;
    const schema = schemaByTool.get(block.name);
    if (
      schema !== undefined &&
      block.arguments !== null &&
      typeof block.arguments === 'object' &&
      !Array.isArray(block.arguments)
    ) {
      block.arguments = coerceToolArgumentsByJsonSchema(
        block.arguments as Record<string, unknown>,
        schema,
      ) as ToolCall['arguments'];
    }
  }
  return message;
}

function errorMessageOf(
  model: AnyModel,
  reason: 'error' | 'aborted',
  error: unknown,
): AssistantMessage {
  const message = error instanceof Error ? error.message : String(error);
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: reason,
    ...(reason === 'error' ? { errorMessage: message } : {}),
    timestamp: Date.now(),
  };
}

function fallbackDiagnostic(event: ModelFallbackSwitchEvent): AssistantMessageDiagnostic {
  return {
    type: PI_FALLBACK_DIAGNOSTIC_TYPE,
    timestamp: Date.now(),
    details: {
      from: { keyId: event.from.keyId, modelId: event.from.modelId },
      to: { keyId: event.to.keyId, modelId: event.to.modelId },
      reason: event.reason,
      attempt: event.attempt,
    },
  };
}

// ── 思维档位映射（pi ThinkingLevel → closure ThinkingControl）──
//
// pi vocabulary: minimal|low|medium|high|xhigh|max（'off' 在 generation.js 上游被剔除，
// 不会到达 provider）。closure vocabulary: off|low|medium|high|max|custom——无
// minimal/xhigh 档，就近收敛（minimal→low，xhigh→high），不伪造不存在的档位。

function thinkingControlOf(
  reasoning: SimpleStreamOptions['reasoning'],
): ThinkingControl | undefined {
  switch (reasoning) {
    case undefined:
      return undefined;
    case 'minimal':
    case 'low':
      return { level: 'low' };
    case 'medium':
      return { level: 'medium' };
    case 'high':
    case 'xhigh':
      return { level: 'high' };
    case 'max':
      return { level: 'max' };
  }
}

// ── 请求装配 ──

interface GatewayRequestContext {
  readonly model: Model<string>;
  readonly background: boolean;
  /** D2-I02：发起请求的 assignment provider id（::fb 链冻结键）。 */
  readonly providerId?: string;
}

function buildPayload(
  ctx: GatewayRequestContext,
  messages: readonly Message[],
  options: SimpleStreamOptions | undefined,
  fallbacks: readonly GenerateFallbackEntry[] | undefined,
  providerOutputCap: number | undefined,
  generation: PiNativeGenerationControls | undefined,
): GenerateTextPayload {
  const { wireMessages, tools } = mapTranscriptToWire(messages);
  const thinking = generation?.thinking ?? thinkingControlOf(options?.reasoning);
  // MR-3 D5（root 修正 A5）：调用方输出上限上 wire——与本 options 的 maxTokens
  //（native host stream 设置）同时存在时取较紧值；两者皆缺 = 无上限（既有现状），
  // 不被目录 65_536 顶替。
  const capCandidates =
    options?.maxTokens !== undefined
      ? [options.maxTokens, ...(providerOutputCap !== undefined ? [providerOutputCap] : [])]
      : providerOutputCap !== undefined
        ? [providerOutputCap]
        : [];
  const maxTokens = capCandidates.length > 0 ? Math.min(...capCandidates) : undefined;
  const request: TextGenerationRequest = {
    model: ctx.model.id,
    messages: wireMessages.length > 0 ? wireMessages : [{ role: 'user', content: '' }],
    ...(generation?.temperature !== undefined
      ? { temperature: generation.temperature }
      : options?.temperature !== undefined
        ? { temperature: options.temperature }
        : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(tools.length > 0
      ? {
          tools: tools.map((tool) => ({
            type: 'function' as const,
            function: {
              name: tool.name,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              parameters: tool.parameters as unknown,
            },
          })),
        }
      : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    // lane：dialogue 孪生 = leader 既有语义（60s 首事件）；::bg 孪生 = child 既有
    // background 语义。cacheControl 同源分岔：leader 主调用恒 true（C 批 W_c2），
    // TVD 多轮求解循环在支持缓存的 API 协议显式开启 prompt caching（Wave 12 P1），
    // 其余 child 车道现状不置位（agent-loop 不传 → 缺省零变化）。
    ...(ctx.background ? { lane: 'background' as const } : { lane: 'dialogue' as const }),
    ...(generation?.cacheControl !== undefined
      ? { cacheControl: generation.cacheControl }
      : !ctx.background ||
          (tools.some((tool) => tool.name.startsWith('tvd_')) &&
            ctx.model.api !== 'openai-codex-responses')
        ? { cacheControl: true }
        : {}),
  };
  return {
    ref: { keyId: realKeyIdOf(ctx.model.provider), modelId: ctx.model.id },
    request,
    ...(fallbacks !== undefined && fallbacks.length > 0 ? { fallbacks: [...fallbacks] } : {}),
  };
}

// ── 事件流发射（pi AssistantMessageEvent 协议）──
//
// 流式：onDelta 通道（text/reasoning/tool）→ text_delta/thinking_delta/toolcall_delta，
// 通道切换即闭旧块开新块；终帧 done 携带按响应重建的权威 AssistantMessage。非流式
// （responseMode:'json' / streamingDisabled 由 gateway 内部处理，此处不重复判定）：
// handleGenerateText 完整响应一次映射，发射等价事件序列（单发 delta），协议不变。

interface StreamEmitter {
  /** 生长中的 partial（pi 约定：provider 可持续变异同一对象，消费者同步拷贝）。 */
  readonly partial: AssistantMessage;
  emitStart(): void;
  emitThinkingDelta(delta: string): void;
  emitTextDelta(delta: string): void;
  emitToolDelta(name: string | undefined, delta: string): void;
  finish(message: AssistantMessage): void;
  fail(
    reason: 'error' | 'aborted',
    error: unknown,
    diagnostics?: AssistantMessageDiagnostic[],
    native?: AssistantMessage,
  ): void;
}

export function createEmitter(out: AssistantMessageEventStream, model: AnyModel): StreamEmitter {
  const partial: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: 'pending',
    timestamp: Date.now(),
  };
  let started = false;
  /** 当前开放块通道 → content index；通道切换时闭块（块结束事件可省略 content 由 done 权威）。 */
  let openChannel: 'thinking' | 'text' | 'tool' | undefined;
  let openIndex = -1;
  const ensureStarted = () => {
    if (!started) {
      started = true;
      out.push({ type: 'start', partial });
    }
  };
  const openBlock = (channel: 'thinking' | 'text' | 'tool'): number => {
    const index = partial.content.length;
    if (channel === 'thinking') {
      partial.content.push({ type: 'thinking', thinking: '' });
      out.push({ type: 'thinking_start', contentIndex: index, partial });
    } else if (channel === 'text') {
      partial.content.push({ type: 'text', text: '' });
      out.push({ type: 'text_start', contentIndex: index, partial });
    } else {
      // 工具参数流：id 在终帧权威（wire delta 不携带）；partial 阶段不可执行。
      partial.content.push({ type: 'toolCall', id: '', name: '', arguments: {} });
      out.push({ type: 'toolcall_start', contentIndex: index, partial });
    }
    openChannel = channel;
    openIndex = index;
    return index;
  };
  const closeOpenBlock = () => {
    if (openChannel !== undefined) {
      const block = partial.content[openIndex];
      if (block.type === 'thinking') {
        out.push({
          type: 'thinking_end',
          contentIndex: openIndex,
          content: block.thinking,
          partial,
        });
      } else if (block.type === 'text') {
        out.push({ type: 'text_end', contentIndex: openIndex, content: block.text, partial });
      } else {
        out.push({ type: 'toolcall_end', contentIndex: openIndex, toolCall: block, partial });
      }
      openChannel = undefined;
      openIndex = -1;
    }
  };
  return {
    partial,
    emitStart: ensureStarted,
    emitThinkingDelta(delta: string) {
      ensureStarted();
      if (openChannel !== 'thinking') {
        closeOpenBlock();
        openBlock('thinking');
      }
      const block = partial.content[openIndex] as ThinkingContent;
      block.thinking += delta;
      out.push({ type: 'thinking_delta', contentIndex: openIndex, delta, partial });
    },
    emitTextDelta(delta: string) {
      ensureStarted();
      if (openChannel !== 'text') {
        closeOpenBlock();
        openBlock('text');
      }
      const block = partial.content[openIndex] as TextContent;
      block.text += delta;
      out.push({ type: 'text_delta', contentIndex: openIndex, delta, partial });
    },
    emitToolDelta(name: string | undefined, delta: string) {
      ensureStarted();
      if (
        openChannel !== 'tool' ||
        (name !== undefined && (partial.content[openIndex] as ToolCall).name !== name)
      ) {
        closeOpenBlock();
        openBlock('tool');
        if (name !== undefined) (partial.content[openIndex] as ToolCall).name = name;
      }
      // 参数增量追加进 partial 的私有暂存（arguments 是 JsonObject，无法存字符串增量；
      // 权威参数由终帧 toolCalls 提供，partial 仅活性信号）。
      const block = partial.content[openIndex] as ToolCall & { __argsBuffer?: string };
      block.__argsBuffer = (block.__argsBuffer ?? '') + delta;
      out.push({ type: 'toolcall_delta', contentIndex: openIndex, delta, partial });
    },
    finish(message: AssistantMessage) {
      ensureStarted();
      closeOpenBlock();
      out.push({
        type: 'done',
        reason:
          message.stopReason === 'toolUse'
            ? 'toolUse'
            : message.stopReason === 'length'
              ? 'length'
              : 'stop',
        message,
      });
    },
    fail(
      reason: 'error' | 'aborted',
      error: unknown,
      diagnostics?: AssistantMessageDiagnostic[],
      native?: AssistantMessage,
    ) {
      ensureStarted();
      const message =
        native !== undefined
          ? {
              ...native,
              stopReason: reason,
              errorMessage: error instanceof Error ? error.message : String(error),
            }
          : errorMessageOf(model, reason, error);
      if (diagnostics !== undefined && diagnostics.length > 0)
        message.diagnostics = [...(message.diagnostics ?? []), ...diagnostics];
      out.push({ type: 'error', reason, error: message });
    },
  };
}

// ── Provider 构建 ──

export interface GatewayModelSpec {
  readonly keyId: string;
  readonly modelId: string;
  /** true 注册到 `${keyId}::bg` 后台孪生（child/card 车道）。 */
  readonly background?: boolean;
  /**
   * D2-I02：显式 assignment provider id（resolveAssignmentProviderId 产物）。
   * 提供时模型注册到该精确 id（含 `::fb<hash>` 链后缀）；缺省按 keyId/background 推导。
   */
  readonly providerId?: string;
  /** 目录估计值（native token 记账用；真限额由 gateway/provider 侧执行）。 */
  readonly reasoning?: boolean;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  /** Complete configured catalog limits: omitted values clear earlier estimates. Partial calls omit this marker. */
  readonly configuredLimits?: true;
  /** Protocol from the complete Main configuration snapshot, never inferred from key names. */
  readonly protocol?: ModelProtocol;
}

/**
 * D5 run-budget（§5e.3）：VALIDATED 硬限额——与上面的目录估计值严格分离。来源只
 * 能是 trusted 注册面（`GatewayModelsHandle.setModelHardLimits`——main-process 唯一
 * 写者，无 IPC/renderer 写路径）：provider contract / host 侧已批注册 / 私有普通
 * responder contract（fixture）。估计值/缺省值/caller 数值声明永不进入本形状；
 * 缺失即无可证请求上界（budget-required 派发 typed 拒 no-justifiable-request-bound）。
 */
export interface GatewayModelHardLimits {
  readonly plan?: import('../../../../../../../packages/shared-contracts/src/contracts/chatgptPlanAccounting').ChatgptPlanInherentBound;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  /** trusted 来源标识（如 `provider-contract:<name>` / `ordinary-responder:<id>`），冻结进 attempt hold。 */
  readonly provenance: string;
  readonly version: 1;
}

export interface GatewayModelsHandle {
  /** Main-only registration; no renderer/config hard-limit evidence is accepted here. */
  registerChatgptPlan(input: NativeChatgptPlanRegistration): void;
  chatgptPlan(ref: ModelRef): RegisteredChatgptPlan | undefined;
  prepareChatgptPlan?(ref: ModelRef, signal: AbortSignal): Promise<void> | void;
  /** 交给 openClosurePiDurableRuntime(options.models) 的内层实例（host 另持引用注册）。 */
  readonly models: MutableModels;
  bindExternalTurn?(conversationId: string, turn: NativeExternalTurn): () => void;
  /** One HTTP physical request. The caller supplies an admitted native preparation context; native owns every tool round. */
  generateHttpFallback(
    spec: {
      ref: ModelRef;
      background: boolean;
      maxOutputTokens?: number;
      generation?: PiNativeGenerationControls;
    },
    messages: readonly Message[],
    options: SimpleStreamOptions | undefined,
    onDelta: (delta: GenerationDelta) => void,
    onUsage: (usage: GenerationUsage) => void,
  ): Promise<{ message: AssistantMessage; usage?: GenerationUsage }>;

  /** 幂等注册一个模型目录条目（含其 provider；::bg/::fb 派生 id 按需）。 */
  ensureModel(spec: GatewayModelSpec): void;
  /**
   * D5 run-budget（§5e.3）：登记 (keyId, modelId) 的 VALIDATED 硬限额并重建受影响
   * provider 的目录条目（条目经 `closureHardLimits` 携带；host Models wrapper 读它
   * 写 carrier.modelHardLimits）。main-process trusted 注册面——无 IPC/renderer 写
   * 路径；测试 fixture、root 已批 provider-contract 导入与 §5f.1 普通生产配置消费点
   * （modelHardLimitsConfig.ts，`<project>/.orison/model-hard-limits.json`）是既有
   * 消费点。`modelId='*'` = key 级共享声明（该 key 全部 modelId 的缺省——精确
   * (keyId, modelId) 登记优先于通配）。clear（undefined）撤销登记。
   */
  setModelHardLimits(
    keyId: string,
    modelId: string,
    hardLimits: GatewayModelHardLimits | undefined,
  ): void;
  /**
   * D2-I02：把某 assignment provider（resolveAssignmentProviderId 产物）的 fallback
   * 链冻结到该 provider 自己的名下——同项目并发 conversation 的不同链不再经共享
   * laneFallbacks 互踩（每条物理请求按自己 provider 的链派发）。lane 级
   * setLaneFallbacks 保留为无 assignment provider 的兼容/测试路径。
   */
  setProviderFallbacks(
    providerId: string,
    fallbacks: readonly GenerateFallbackEntry[] | undefined,
  ): void;
  /**
   * MR-3 D5（root 修正 A5）：把某 assignment provider（resolveAssignmentProviderId
   * `::cap` 产物）的调用方输出 token 上限冻结到该 provider 名下——物理派发把它上
   * provider wire（buildPayload 与 streamOptions.maxTokens 取较紧值），不被共享
   * 目录 maxTokens（catalog 65_536）静默顶替。缺省无 cap = 既有现状。
   */
  setProviderOutputCap(providerId: string, cap: number | undefined): void;
  setProviderGeneration(providerId: string, generation: PiNativeGenerationControls): void;
  /**
   * 更新某车道的 fallback 链（兼容路径：无 assignment provider 的调用方）。
   *
   * native options 无 per-request 通道（settings.stream 静态；invocationMetadata 只承
   * 载 carrier）。生产 dialogue/child/card 车道已按 D2-I02 迁到 per-assignment
   * provider（setProviderFallbacks）；本方法仅供受控测试/未迁移 caller。
   */
  setLaneFallbacks(
    lane: 'dialogue' | 'background',
    fallbacks: readonly GenerateFallbackEntry[] | undefined,
  ): void;
}

/** pi 目录合成 api id：不冒充任何已验证的上游 API profile。 */
const CLOSURE_GATEWAY_API = 'closure-gateway';

/**
 * 受控测试注入：底层 gateway 派发缝（缺省 = 真 handleGenerateText/Stream）。
 * D2 fixture（dialogue/child/card 车道）经此注入脚本化响应，不经网络/凭据；
 * 生产路径不传——真实计费/超时/回落语义仍在 shell gateway 侧单源。
 */
export interface GatewayDispatchCall {
  readonly payload: GenerateTextPayload;
  readonly signal: AbortSignal | undefined;
  /** D-PORT-05 显式 json（真非流 wire）或缺省流式。 */
  readonly responseMode: 'json' | 'stream';
  /** 流式增量通道（json 模式缺席）。 */
  readonly onDelta: ((delta: GenerationDelta) => void) | undefined;
  readonly onFallback: (event: ModelFallbackSwitchEvent) => void;
  readonly native: PiTextCarrierContext;
}

export type GatewayDispatchFn = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

function buildModelEntry(
  spec: GatewayModelSpec,
  providerId: string,
  hardLimits: GatewayModelHardLimits | undefined,
): Model<string> {
  const verifiedContextWindow =
    spec.contextWindow !== undefined &&
    Number.isSafeInteger(spec.contextWindow) &&
    spec.contextWindow > 0
      ? spec.contextWindow
      : hardLimits !== undefined &&
          Number.isSafeInteger(hardLimits.contextWindow) &&
          hardLimits.contextWindow > 0
        ? hardLimits.contextWindow
        : undefined;
  return {
    id: spec.modelId,
    name: spec.modelId,
    api: CLOSURE_GATEWAY_API,
    provider: providerId,
    baseUrl: 'closure://gateway',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: spec.reasoning ?? true,
    contextWindow: spec.contextWindow ?? 200_000,
    maxTokens: spec.maxTokens ?? 65_536,
    ...(verifiedContextWindow !== undefined ? { verifiedContextWindow } : {}),
    ...(hardLimits !== undefined ? { closureHardLimits: hardLimits } : {}),
  } as Model<string>;
}

/** provider auth：恒 configured——真实凭据由 gateway resolveModel 在请求侧解析。 */
const alwaysConfiguredAuth = (keyId: string) => ({
  apiKey: {
    name: `Closure shell gateway (${keyId})`,
    resolve: async () => ({ auth: {}, source: 'closure-shell-gateway' }),
  },
});

export interface GatewayModelsOptions {
  readonly log?: (message: string) => void;
  /** Main supplies current selected-account evidence; no renderer registration input. */
  readonly prepareChatgptPlan?: (
    ref: ModelRef,
    signal: AbortSignal,
  ) => Promise<NativeChatgptPlanRegistration> | undefined;
  /** 受控测试注入（缺省真 gateway 派发）。 */
  readonly gatewayDispatch?: GatewayDispatchFn;
}

export function createGatewayModels(options: GatewayModelsOptions = {}): GatewayModelsHandle {
  const plans = new Map<string, RegisteredChatgptPlan>();
  const planOf = (ref: ModelRef) => plans.get(`${ref.keyId}\u0000${ref.modelId}`);
  const models = markNativeGatewayModels(createModels());
  const externalTurns = new Map<string, NativeExternalTurn>();
  Object.assign(models, {
    [EXTERNAL_MODELS]: (carrier: { conversationId: string }) =>
      externalTurns.get(String(carrier.conversationId)),
  });
  const log = options.log ?? (() => undefined);
  const gatewayDispatch = options.gatewayDispatch;
  /** providerId → 已注册 modelId 集（setProvider 整体替换，自持目录再重建）。 */
  const catalog = new Map<string, Set<string>>();
  /** §5e.3：(keyId, modelId) → VALIDATED 硬限额（trusted setModelHardLimits 唯一写者）。 */
  const hardLimitsRegistry = new Map<string, GatewayModelHardLimits>();
  const hardLimitsKey = (keyId: string, modelId: string) => `${keyId}\u0000${modelId}`;
  /** §5f.1：key 级通配缺省（modelId='*'）——精确登记优先，miss 才落通配。 */
  const HARD_LIMITS_WILDCARD_MODEL = '*';
  const hardLimitsOf = (keyId: string, modelId: string): GatewayModelHardLimits | undefined => {
    const plan = planOf({ keyId, modelId });
    if (plan) return plan.hardLimits;
    return (
      hardLimitsRegistry.get(hardLimitsKey(keyId, modelId)) ??
      hardLimitsRegistry.get(hardLimitsKey(keyId, HARD_LIMITS_WILDCARD_MODEL))
    );
  };
  /** D2-I02：assignment provider → 冻结 fallback 链（派发时刻读取；per-provider 隔离）。 */
  const providerFallbacks = new Map<string, readonly GenerateFallbackEntry[] | undefined>();
  /** MR-3 D5（root 修正 A5）：assignment provider → 调用方输出上限（派发时刻读取）。 */
  const providerOutputCaps = new Map<string, number | undefined>();
  const providerGeneration = new Map<string, PiNativeGenerationControls>();
  /** CR-45（Closure review edge#4）：providerId+modelId → ensureModel 原始注册 spec
   * （reasoning/contextWindow/maxTokens 自定义值）——setModelHardLimits 重建目录时
   * 展开原 spec，不再裸 { keyId, modelId } 重建把这些字段重置为默认。 */
  const savedSpecs = new Map<string, GatewayModelSpec>();
  const savedSpecsKey = (providerId: string, modelId: string) => `${providerId}\u0000${modelId}`;
  /** 车道 → 当前 fallback 链快照（兼容路径；派发时刻读取）。 */
  const laneFallbacks: {
    dialogue: readonly GenerateFallbackEntry[] | undefined;
    background: readonly GenerateFallbackEntry[] | undefined;
  } = {
    dialogue: undefined,
    background: undefined,
  };

  const installProvider = (providerId: string, entries: Iterable<Model<string>>): void => {
    const registeredEntries = [...entries];
    for (const model of registeredEntries) {
      const plan = planOf({ keyId: realKeyIdOf(providerId), modelId: model.id });
      if (plan) bindPlanModel(model, plan);
    }
    const background = providerId
      .slice(realKeyIdOf(providerId).length)
      .startsWith(PI_BACKGROUND_PROVIDER_SUFFIX);
    const provider: Provider = createProvider({
      id: providerId,
      name: `Closure gateway (${realKeyIdOf(providerId)})`,
      auth: alwaysConfiguredAuth(realKeyIdOf(providerId)),
      models: registeredEntries,
      api: {
        stream: (model, context, streamOptions) =>
          dispatchStream({ model, providerId, background }, context, streamOptions),
        streamSimple: (model, context, streamOptions) =>
          dispatchStream({ model, providerId, background }, context, streamOptions),
        // deferred 真实 resume 语义由 provider 决定；closure gateway 无 provider 侧
        // deferred 句柄——显式拒绝，不制造完成（D-PORT-05 缺省语义）。
        fetchDeferred: (_model, handle) => {
          const out = createAssistantMessageEventStream();
          const error = new Error(
            `deferred responses are not supported by the closure gateway (handle ${handle.id})`,
          );
          out.push({
            type: 'error',
            reason: 'error',
            error: errorMessageOf(_model, 'error', error),
          });
          return out;
        },
        cancelDeferred: async () => undefined,
      },
    });
    models.setProvider(provider);
  };

  const ensureModel = (spec: GatewayModelSpec): void => {
    const providerId =
      spec.providerId !== undefined
        ? spec.providerId
        : spec.background === true
          ? `${spec.keyId}${PI_BACKGROUND_PROVIDER_SUFFIX}`
          : spec.keyId;
    let entries = catalog.get(providerId);
    if (entries === undefined) {
      entries = new Set();
      catalog.set(providerId, entries);
    }
    const previous = savedSpecs.get(savedSpecsKey(providerId, spec.modelId));
    const hasExplicitLimits = spec.contextWindow !== undefined || spec.maxTokens !== undefined;
    const resetConfiguredLimits =
      spec.configuredLimits === true && (previous?.configuredLimits === true || hasExplicitLimits);
    const next = {
      ...previous,
      ...spec,
      configuredLimits: hasExplicitLimits
        ? spec.configuredLimits
        : resetConfiguredLimits
          ? true
          : previous?.configuredLimits,
      contextWindow:
        spec.contextWindow ?? (resetConfiguredLimits ? undefined : previous?.contextWindow),
      maxTokens: spec.maxTokens ?? (resetConfiguredLimits ? undefined : previous?.maxTokens),
      reasoning: spec.reasoning ?? previous?.reasoning,
      protocol: spec.protocol ?? previous?.protocol,
    };
    if (
      entries.has(spec.modelId) &&
      next.contextWindow === previous?.contextWindow &&
      next.maxTokens === previous?.maxTokens &&
      next.reasoning === previous?.reasoning &&
      next.protocol === previous?.protocol
    )
      return;
    entries.add(spec.modelId);
    savedSpecs.set(savedSpecsKey(providerId, spec.modelId), next);
    // CR-45：整 provider 重建按各 modelId 自己的 savedSpec 展开——新 spec 不再渗给
    // 同 provider 既有 model（reasoning/contextWindow/maxTokens 字段各归各）。
    installProvider(
      providerId,
      [...entries].map((modelId) =>
        buildModelEntry(
          { ...(savedSpecs.get(savedSpecsKey(providerId, modelId)) ?? spec), modelId },
          providerId,
          hardLimitsOf(realKeyIdOf(providerId), modelId),
        ),
      ),
    );
    log(`pi gateway provider ${providerId}: registered model ${spec.modelId}`);
  };

  const setModelHardLimits = (
    keyId: string,
    modelId: string,
    hardLimits: GatewayModelHardLimits | undefined,
  ): void => {
    if (hardLimits === undefined) {
      hardLimitsRegistry.delete(hardLimitsKey(keyId, modelId));
    } else {
      const valid =
        Number.isInteger(hardLimits.contextWindow) &&
        hardLimits.contextWindow > 0 &&
        Number.isInteger(hardLimits.maxOutputTokens) &&
        hardLimits.maxOutputTokens > 0 &&
        typeof hardLimits.provenance === 'string' &&
        hardLimits.provenance !== '' &&
        hardLimits.version === 1;
      if (!valid) {
        log(`pi gateway setModelHardLimits: invalid hard limits for ${keyId}/${modelId} ignored`);
        return;
      }
      hardLimitsRegistry.set(hardLimitsKey(keyId, modelId), hardLimits);
    }
    // 受影响 provider 的目录条目整体重建（条目携带 closureHardLimits 快照）。
    // CR-45：按 savedSpecs 展开原始注册面（reasoning/contextWindow/maxTokens），
    // 不以裸 { keyId, modelId } 重建重置为默认。
    for (const [providerId, entries] of catalog) {
      if (realKeyIdOf(providerId) !== keyId) continue;
      installProvider(
        providerId,
        [...entries].map((mid) =>
          buildModelEntry(
            {
              ...(savedSpecs.get(savedSpecsKey(providerId, mid)) ?? { keyId, modelId: mid }),
              modelId: mid,
            },
            providerId,
            hardLimitsOf(keyId, mid),
          ),
        ),
      );
    }
  };

  const dispatchStream = (
    ctx: GatewayRequestContext,
    originalContext: import('@earendil-works/pi-ai').Context,
    streamOptions: SimpleStreamOptions | undefined,
  ): AssistantMessageEventStream => {
    const messages = originalContext.messages;
    const out = createAssistantMessageEventStream();
    const preparation = currentNativeCarrierPreparationContext();
    const plan = planOf({ keyId: realKeyIdOf(ctx.model.provider), modelId: ctx.model.id });
    const planSelected =
      plan !== undefined ||
      savedSpecs.get(savedSpecsKey(ctx.providerId ?? ctx.model.provider, ctx.model.id))
        ?.protocol === 'openai-chatgpt';
    // 派发时刻快照：请求生命周期内链不变。D2-I02：assignment provider 自持链优先
    //（per-conversation 隔离）；无 assignment provider 的调用方回落 lane 级兼容路径。
    const fallbacks =
      ctx.providerId !== undefined && providerFallbacks.has(ctx.providerId)
        ? providerFallbacks.get(ctx.providerId)
        : ctx.background
          ? laneFallbacks.background
          : laneFallbacks.dialogue;
    // MR-3 D5（root 修正 A5）：assignment provider 自持输出上限（::cap 身份冻结）。
    const providerOutputCap =
      ctx.providerId !== undefined && providerOutputCaps.has(ctx.providerId)
        ? providerOutputCaps.get(ctx.providerId)
        : undefined;
    void (async () => {
      const emitter = createEmitter(out, ctx.model);
      const fallbackDiagnostics: AssistantMessageDiagnostic[] = [];
      let nativeMessage: AssistantMessage | undefined;
      try {
        if (planSelected && !plan)
          throw new NativeChatgptPlanAttemptError('main-registration-required');
        const generation =
          ctx.providerId !== undefined ? providerGeneration.get(ctx.providerId) : undefined;
        // CompactionTask supplies an API-default maxTokens = floor(0.8 * reserveTokens)
        // on completeSimple; strip that internal API hint on ChatGPT-plan compaction
        // while preserving explicit providerOutputCap and generation hard-cap checks.
        const effectiveStreamOptions =
          plan !== undefined &&
          preparation?.kind === 'compaction-summary' &&
          providerOutputCap === undefined &&
          streamOptions?.maxTokens !== undefined
            ? { ...streamOptions, maxTokens: undefined }
            : streamOptions;
        const payload = buildPayload(
          ctx,
          messages,
          effectiveStreamOptions,
          fallbacks,
          providerOutputCap,
          generation,
        );
        const onFallback = (event: ModelFallbackSwitchEvent): void => {
          fallbackDiagnostics.push(fallbackDiagnostic(event));
        };
        const emitGatewayDelta = (delta: GenerationDelta): void => {
          if (delta.type === 'text') emitter.emitTextDelta(delta.delta);
          else if (delta.type === 'reasoning') emitter.emitThinkingDelta(delta.delta);
          else emitter.emitToolDelta(delta.toolName, delta.delta);
        };
        // D-PORT-05：显式 json 模式走真非流 wire（gateway 非流路径）；缺省流式。
        const responseMode =
          generation?.responseMode ??
          ((streamOptions as { responseMode?: 'json' } | undefined)?.responseMode === 'json'
            ? 'json'
            : 'stream');
        const native: PiTextCarrierContext = {
          context: { ...originalContext, messages: [...messages] },
          ...(generation?.thinking === undefined || generation.thinking.level === 'auto'
            ? { reasoningEffort: streamOptions?.reasoning }
            : {}),
          onMessage: (message) => {
            nativeMessage = message;
          },
          ...(preparation?.onUsage === undefined ? {} : { onUsage: preparation.onUsage }),
          ...(preparation !== undefined
            ? { preparation, imageSourceChecks: new Set<() => void>() }
            : {}),
        };
        const response =
          plan !== undefined
            ? await generateNativeChatgptPlanAttempt(payload.request, native, emitGatewayDelta, {
                signal: streamOptions?.signal,
                responseMode,
              })
            : gatewayDispatch !== undefined
              ? await gatewayDispatch({
                  payload,
                  signal: streamOptions?.signal,
                  responseMode,
                  onDelta: responseMode === 'stream' ? emitGatewayDelta : undefined,
                  onFallback,
                  native,
                })
              : responseMode === 'json'
                ? await handleGenerateText(payload, streamOptions?.signal, onFallback, native)
                : await handleGenerateTextStream(
                    payload,
                    streamOptions?.signal,
                    emitGatewayDelta,
                    onFallback,
                    native,
                  );
        const message = coerceAssistantToolCallArguments(
          nativeMessage ?? assistantMessageOf(ctx.model, response, streamOptions?.reasoning),
          payload.request.tools,
          originalContext.tools,
        );
        if (fallbackDiagnostics.length > 0)
          message.diagnostics = [...(message.diagnostics ?? []), ...fallbackDiagnostics];
        // content_filter 等错误终态：走 error 事件（native 重试/记账路径），不伪造 done。
        if (message.stopReason === 'error') {
          emitter.fail(
            'error',
            new Error(message.errorMessage ?? 'provider error'),
            fallbackDiagnostics,
            nativeMessage,
          );
        } else {
          emitter.finish(message);
        }
      } catch (error) {
        const reason = streamOptions?.signal?.aborted === true ? 'aborted' : 'error';
        if (planSelected) {
          // Pi's retry classifier consumes message text after shell error classes are projected away.
          const code =
            reason === 'aborted'
              ? 'cancelled'
              : error instanceof NativeChatgptPlanAttemptError
                ? error.code
                : 'attempt-failed';
          emitter.fail(reason, new Error('chatgpt-plan-nonretryable'), [
            {
              type: 'closure.chatgpt-plan-nonretryable',
              timestamp: Date.now(),
              details: { retryable: false, code },
            },
          ]);
        } else emitter.fail(reason, error, fallbackDiagnostics, nativeMessage);
      } finally {
        out.end();
      }
    })();
    return out;
  };

  return {
    models,
    registerChatgptPlan(input) {
      const plan = registerNativeChatgptPlan(input);
      plans.set(`${plan.binding.keyId}\u0000${plan.binding.modelId}`, plan);
      setModelHardLimits(plan.binding.keyId, plan.binding.modelId, plan.hardLimits);
      ensureModel({
        keyId: plan.binding.keyId,
        modelId: plan.binding.modelId,
        protocol: 'openai-chatgpt',
        ...(plan.hardLimits === undefined
          ? {}
          : {
              contextWindow: plan.hardLimits.contextWindow,
              maxTokens: plan.hardLimits.maxOutputTokens,
            }),
      });
    },
    chatgptPlan: planOf,
    ...(options.prepareChatgptPlan
      ? {
          prepareChatgptPlan(ref: ModelRef, signal: AbortSignal) {
            const preparation = options.prepareChatgptPlan!(ref, signal);
            if (!preparation) {
              if (planOf(ref)) throw new Error('chatgpt-plan-config-selection-changed');
              return;
            }
            return preparation.then((registration) => {
              signal.throwIfAborted();
              this.registerChatgptPlan(registration);
            });
          },
        }
      : {}),
    async generateHttpFallback(spec, messages, streamOptions, onDelta, onUsage) {
      const providerId = resolveAssignmentProviderId(
        spec.ref.keyId,
        spec.background,
        undefined,
        spec.maxOutputTokens,
        spec.generation,
      );
      ensureModel({ ...spec.ref, background: spec.background, providerId });
      const model = models.getModel(providerId, spec.ref.modelId);
      if (!model) throw new Error('native-http-fallback-model-unavailable');
      const payload = buildPayload(
        { model: model as Model<string>, providerId, background: spec.background },
        messages,
        streamOptions,
        [],
        spec.maxOutputTokens,
        spec.generation,
      );
      const preparation = currentNativeCarrierPreparationContext();
      let nativeMessage: AssistantMessage | undefined;
      const native: PiTextCarrierContext = {
        context: { messages: [...messages] },
        onUsage,
        onMessage: (message) => {
          nativeMessage = message;
        },
        ...(preparation ? { preparation, imageSourceChecks: new Set<() => void>() } : {}),
      };
      const responseMode = spec.generation?.responseMode ?? 'stream';
      const response = gatewayDispatch
        ? await gatewayDispatch({
            payload,
            signal: streamOptions?.signal,
            responseMode,
            onDelta: responseMode === 'stream' ? onDelta : undefined,
            onFallback: () => {
              throw new Error('native-http-fallback-nested-loop-refused');
            },
            native,
          })
        : responseMode === 'json'
          ? await handleGenerateText(payload, streamOptions?.signal, undefined, native)
          : await handleGenerateTextStream(
              payload,
              streamOptions?.signal,
              onDelta,
              undefined,
              native,
            );
      return {
        message: coerceAssistantToolCallArguments(
          nativeMessage ?? assistantMessageOf(model, response, streamOptions?.reasoning),
          payload.request.tools,
        ),
        ...(response.usage ? { usage: response.usage } : {}),
      };
    },
    bindExternalTurn(conversationId, turn) {
      if (externalTurns.has(conversationId)) throw new Error('cli-native-conversation-busy');
      externalTurns.set(conversationId, turn);
      return () => {
        if (externalTurns.get(conversationId) === turn) externalTurns.delete(conversationId);
      };
    },
    ensureModel,
    setModelHardLimits,
    setProviderFallbacks(providerId, fallbacks) {
      providerFallbacks.set(providerId, fallbacks);
    },
    setProviderOutputCap(providerId, cap) {
      providerOutputCaps.set(providerId, cap);
    },
    setProviderGeneration(providerId, generation) {
      providerGeneration.set(providerId, {
        ...generation,
        ...(generation.thinking !== undefined ? { thinking: { ...generation.thinking } } : {}),
      });
    },
    setLaneFallbacks(lane, fallbacks) {
      laneFallbacks[lane] = fallbacks;
    },
  };
}
