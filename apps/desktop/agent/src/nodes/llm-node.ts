import { randomUUID } from 'node:crypto';
import {
  truncateUtf8HeadTail,
  utf8ByteLength,
  type GenerateFallbackEntry,
  type ReusableAgentNodeContract,
  type ThinkingControl,
} from '@closure/shared-contracts';
import type { AgentNode, NodeResult, NodeRunInput, RunSnapshot } from '../contracts/run';
import type { GenerateOptions, GenerateResult, GenerationDelta } from '../provider/ipc-provider';
import type { SessionMessage, ToolDefinition } from '../types';
import { loadAgentPrompt } from '../prompt/agentPrompt';
import { renderTemplate } from '../prompt/template';
import { logger } from '../logger';
import {
  buildSmartRetryDirective,
  classifyLlmNodeParseFailure,
  type LlmNodeFailureCategory,
} from './llmNodeRetryDiagnostics';
import { currentNativeChapterOperation } from './native-chapter-operation';

/** 与 provider generate 兼容的子集签名（去掉 cacheConfig——节点不用）。供 deps 注入 + mock 测试。 */
export type GenerateFn = (
  messages: SessionMessage[],
  system: string,
  tools: ToolDefinition[],
  abortSignal: AbortSignal,
  opts?: GenerateOptions,
) => Promise<GenerateResult>;

export interface LlmNodeConfig {
  nodeId: string;
  role: string;
  contract: ReusableAgentNodeContract | null;
  /** 从 run.artifacts 抽 vars（如 chapterTask/storyPlan/projectContext）注入 yaml user 段。 */
  buildPrompt: (run: RunSnapshot) => Record<string, string>;
  /**
   * Optional bounded inline multimodal visual evidence images (<= 3 images, <= 7500 tokens)
   * attached to the initial user message when the target model supports vision.
   */
  buildUserImages?: (run: RunSnapshot, deps: LlmNodeDeps) => SessionMessage['inlineImages'];
  /**
   * 解析 generate 返回的 content（JSON.parse + Zod 校验）→ NodeResult（含 stateKey + artifact）。
   * 抛错（parse/Zod 失败）时工厂会重试一次，再失败兜底 error artifact。
   */
  parseOutput: (content: string, run: RunSnapshot) => NodeResult;
  /**
   * 可选：跳过 LLM 调用（design §4 实现决断 / implement.md 5.1b）。
   *
   * 用于回环首圈：revision-optimizer（链流程重排 C1）在链序上位于 multi-review 前，首圈时
   * review.latest 缺。若不跳过，requiredArtifactKeys 放 review.latest 会首圈 blocked；放 required
   * 外又得在 run 里判。故用 shouldSkip(run) 判「无 review.latest」→ 走 skipResult（首圈 no-op 标记
   * / 外部预置意图透传，不调 generate），否则走正常 generate+parse。
   * （历史：Story 4.0 targeted-revision 首跑 pass-through 同款机制——该节点已随 09-13 W1d 退役，
   * dormant 工厂仍在用。）
   */
  shouldSkip?: (run: RunSnapshot) => boolean;
  /** shouldSkip 返 true 时的产出（如 pass-through draft.initial）。缺省 → {stateKey:nodeId, artifact:{skipped:true}}。 */
  skipResult?: (run: RunSnapshot) => NodeResult;
}

export interface LlmNodeDeps {
  generate: GenerateFn;
  modelRef?: { keyId: string; modelId: string };
  /**
   * S4b（task 08-25 design §1.2/§2）：档位思考策略——与 modelRef 同源（chapter-chain
   * llmDepsFor 从 assignment 归一）。undefined = auto（请求不带字段，字节级零变化）。
   */
  thinking?: ThinkingControl;
  /** 链段 abort 信号（runChain 注入）；缺省新建一个永不 abort 的 controller。 */
  signal?: AbortSignal;
  /**
   * 09-12 子2 fallback chains（H2 透传面）：slot 回退链随 deps 进 generate opts——
   * brief-compiler / revision-guard / targeted-revision / route / 5 轴 extractor 等
   * 单发 JSON 节点同样受链保护。**onFallback 刻意不声明**（design §7：可见性由网关
   * logger.warn 兜底 + 无终态注记消费面，如实接受）。
   */
  fallbacks?: GenerateFallbackEntry[];
  /**
   * 09-12 usage-panel：任务档位/流程标签（chapter-chain llmDepsFor 按 slot 注入；透传
   * generate opts → wire request.taskType → ledger task_type 列）。undefined = 未标注。
   */
  taskType?: string;
  /**
   * 09-13 子2 W1（design §1 思考流）：节点流回调——generate opts 透传 provider onDelta
   * （每次尝试**预分配轮 messageId**，mirror makeAgentLoop 每轮预分配模式——重试轮换 id，
   * UI 侧按轮分段）；tool 通道滤除（同 makeAgentLoop R2 #30——链卡正文只有文本）。
   * 装配侧由 chapter-chain `withNodeStreaming` 注入（补 nodeId/role → workflow onNodeDelta）。
   * 主消费者 = reasoning 思考流；text 同样透传（单发 JSON 节点的裸 text 由 caller 决定
   * 消费与否）。缺省不开（零回归——opts 无 onDelta 键走非流式路径）。
   */
  onDelta?: (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) => void;
  /**
   * Wave 9B: explicit target-model vision capability flag.
   * When false, bounded `CanonicalVisualEvidence` degrades cleanly to text anchor summaries
   * with zero binary image parts attached to the model request.
   */
  modelSupportsVision?: boolean;
}

const MAX_ATTEMPTS = 2;
const LLM_NODE_OVERFLOW_RETRY_CAP_BYTES = 115_000;
const LLM_NODE_OVERFLOW_MIN_TRIM_BYTES = 24_000;
const LLM_NODE_OVERFLOW_SHRINK_RATIO = 0.65;

const AUTH_ERROR_RE =
  /invalid[_ -]?(?:api[_ -]?)?token|\b(?:auth|authentication|unauthorized|forbidden)\b|expired[_ -]?token|\bbearer\b/i;
const OVERFLOW_OR_TRANSFER_LIMIT_RE =
  /cli-acp-input-transfer-unqualified|request[_ -]?too[_ -]?large|payload[_ -]?too[_ -]?large|context[_ -]?length[_ -]?exceeded|maximum context length|exceeds.*context|context window.*exceed|too many tokens|prompt is too long|input length.*exceed|input exceeds/i;

/**
 * Identify provider context-window or ACP input-transfer ceiling errors so `createLlmNode`
 * never appends an extra retry user message that inflates the failing payload further.
 */
export function isContextOrTransferLimitError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; statusCode?: unknown; code?: unknown };
    if (rec.status === 413 || rec.statusCode === 413 || rec.code === 413 || rec.code === '413') {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (!msg || AUTH_ERROR_RE.test(msg)) return false;
  return OVERFLOW_OR_TRANSFER_LIMIT_RE.test(msg);
}

/**
 * 构造一个 LLM 节点：run(input) = buildPrompt(run) → loadAgentPrompt(role) → renderTemplate →
 * 单次 generate → parseOutput（失败重试一次→兜底 error artifact）。
 */
export { MAX_ATTEMPTS };
export function createLlmNode(config: LlmNodeConfig, deps: LlmNodeDeps): AgentNode {
  const {
    nodeId,
    role,
    contract,
    buildPrompt,
    buildUserImages,
    parseOutput,
    shouldSkip,
    skipResult,
  } = config;
  const { generate, modelRef, thinking, signal, fallbacks, taskType, onDelta } = deps;

  return {
    contract,
    async run(input: NodeRunInput): Promise<NodeResult> {
      if (shouldSkip?.(input.run)) {
        return skipResult
          ? skipResult(input.run)
          : { stateKey: nodeId, artifact: { skipped: true, nodeId, role } };
      }

      const vars = buildPrompt(input.run);
      const { system, userTemplate } = await loadAgentPrompt(role);
      const userPrompt = renderTemplate(userTemplate, vars);
      const inlineImages = buildUserImages?.(input.run, deps);
      const messages: SessionMessage[] = [
        {
          id: randomUUID(),
          role: 'user',
          content: userPrompt,
          ...(inlineImages && inlineImages.length > 0 ? { inlineImages } : {}),
          createdAt: Date.now(),
        },
      ];
      const abortSignal = signal ?? new AbortController().signal;

      let lastErr: unknown = null;
      let lastFailureCategory: LlmNodeFailureCategory | undefined;
      let attemptThinking: ThinkingControl | undefined = thinking;
      let attemptsUsed = 0;
      const rawRunId = typeof input.run.runId === 'string' ? input.run.runId.trim() : '';
      const scopedRunId = rawRunId.length > 0 ? rawRunId : randomUUID();
      const baseInvocationKey = `node:${nodeId}:${role}:revision:${input.run.revisionCount ?? 0}`;
      const invocationKey = currentNativeChapterOperation()
        ? baseInvocationKey
        : `run:${scopedRunId}:${baseInvocationKey}`;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        attemptsUsed = attempt;
        let result: GenerateResult;
        try {
          const attemptMessageId = randomUUID();
          result = await generate(messages, system, [], abortSignal, {
            modelRef,
            thinking: attemptThinking,
            taskType,
            invocation: { key: invocationKey, attempt },
            ...(fallbacks?.length ? { fallbacks } : {}),
            ...(onDelta
              ? {
                  onDelta: (d: GenerationDelta) => {
                    if (d.type === 'tool') return;
                    onDelta({ messageId: attemptMessageId, channel: d.type, delta: d.delta });
                  },
                }
              : {}),
          });
        } catch (err) {
          if (isAbortError(err)) throw err; // 取消语义：传播，不吞成 error artifact
          lastErr = err;
          lastFailureCategory = undefined;
          logger.warn(
            { nodeId, role, attempt, err: err instanceof Error ? err.message : String(err) },
            'createLlmNode.run: generate attempt failed',
          );
          if (attempt < MAX_ATTEMPTS && isContextOrTransferLimitError(err)) {
            const currentMsg = messages[0];
            const currentBytes = currentMsg ? utf8ByteLength(currentMsg.content) : 0;
            const hasImages = Boolean(currentMsg?.inlineImages?.length);
            if (!currentMsg || (currentBytes <= LLM_NODE_OVERFLOW_MIN_TRIM_BYTES && !hasImages)) {
              logger.warn(
                { nodeId, role, attempt, currentBytes },
                'createLlmNode.run: overflow/transfer-limit error on compact input → fail fast without appending retry message',
              );
              break;
            }
            const targetBytes = Math.max(
              LLM_NODE_OVERFLOW_MIN_TRIM_BYTES,
              Math.min(
                LLM_NODE_OVERFLOW_RETRY_CAP_BYTES,
                Math.floor(currentBytes * LLM_NODE_OVERFLOW_SHRINK_RATIO),
              ),
            );
            const trimmed =
              currentBytes > targetBytes
                ? truncateUtf8HeadTail(
                    currentMsg.content,
                    targetBytes,
                    '\n\n[input truncated to fit transport/context limit]\n\n',
                  ).text
                : currentMsg.content;
            messages.splice(0, messages.length, {
              id: randomUUID(),
              role: 'user',
              content: trimmed,
              createdAt: Date.now(),
            });
            logger.warn(
              {
                nodeId,
                role,
                attempt,
                beforeBytes: currentBytes,
                afterBytes: utf8ByteLength(trimmed),
                droppedImages: hasImages,
              },
              'createLlmNode.run: overflow/transfer-limit error → trimmed user payload in-place for single retry',
            );
            continue;
          }
          // Non-overflow generate() failure (location/network/auth/provider/transport): fail fast
          // without appending a bogus JSON-repair user message for a wasted second call.
          break;
        }

        try {
          return parseOutput(result.content, input.run);
        } catch (err) {
          if (isAbortError(err)) throw err;
          lastErr = err;
          const errMsg = err instanceof Error ? err.message : String(err);
          const evidence = classifyLlmNodeParseFailure({
            content: result.content,
            finishReason: result.finishReason,
            reasoning: result.reasoning,
            thinkingTokens: result.usage?.thinkingTokens,
            error: err,
          });
          lastFailureCategory = evidence.category;
          logger.warn(
            {
              nodeId,
              role,
              attempt,
              failureCategory: evidence.category,
              finishReason: evidence.finishReason,
              hadReasoning: evidence.hadReasoning,
              err: errMsg,
            },
            'createLlmNode.run: parseOutput attempt failed',
          );
          if (attempt < MAX_ATTEMPTS) {
            const directive = buildSmartRetryDirective({
              evidence,
              rawContent: result.content,
            });
            if (directive.degradeThinkingTo) {
              const shouldTighten =
                directive.degradeThinkingTo === 'off' ||
                (attemptThinking !== undefined &&
                  attemptThinking.level !== 'off' &&
                  attemptThinking.level !== 'low' &&
                  attemptThinking.level !== 'auto');
              if (shouldTighten) {
                attemptThinking = { level: directive.degradeThinkingTo };
              }
            }
            if (directive.mode === 'append_targeted_repair' && directive.retryUserMessage) {
              messages.push({
                id: randomUUID(),
                role: 'user',
                content: directive.retryUserMessage,
                createdAt: Date.now(),
              });
            }
          }
        }
      }

      const message =
        lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'unknown error');
      logger.error(
        { nodeId, role, attemptsUsed, failureCategory: lastFailureCategory, message },
        'createLlmNode.run: all attempts failed → error artifact',
      );
      return {
        stateKey: nodeId,
        artifact: {
          error: true,
          nodeId,
          role,
          ...(lastFailureCategory ? { failureCategory: lastFailureCategory } : {}),
          message: `LLM node "${nodeId}" failed after ${attemptsUsed} ${attemptsUsed === 1 ? 'attempt' : 'attempts'}: ${message}`,
        },
      };
    },
  };
}

export function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  // DOMException(AbortError) / 自定义 AbortError 都以 name 标识（runLoop 用 DOMException）
  return err.name === 'AbortError';
}
