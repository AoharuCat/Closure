/**
 * Wave 19A: Cross-Family Anti-Narcissism Model Router & IPC One-Shot Adapter (`prose/judgeRouting.ts`)
 */

import { generateOneShot } from '../provider/ipc-provider';
import type {
  CrossFamilyJudgeRoutingInput,
  CrossFamilyJudgeRoutingResult,
  JudgeModelCandidate,
  ModelFamily,
  ProseJudgeLlmRunner,
} from './types';

export function detectModelFamily(modelIdOrProvider: string | undefined): ModelFamily {
  const s = (modelIdOrProvider ?? '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (/claude|anthropic/.test(s)) return 'anthropic';
  if (/gemini|google|vertex|neon|hydrogen|carbon/.test(s)) return 'google';
  if (/^gpt|^o[134](?:\b|-)|openai|chatgpt|sol/.test(s)) return 'openai';
  if (/deepseek/.test(s)) return 'deepseek';
  if (/qwen|tongyi|dashscope/.test(s)) return 'qwen';
  if (/glm|zhipu|chatglm/.test(s)) return 'glm';
  if (/kimi|moonshot/.test(s)) return 'moonshot';
  if (/grok|xai/.test(s)) return 'xai';
  if (/llama|meta/.test(s)) return 'meta';
  if (/mistral|mixtral|codestral/.test(s)) return 'mistral';
  if (/ollama|lm-studio|local/.test(s)) return 'local';
  return 'unknown';
}

function resolveCandidateFamily(c: JudgeModelCandidate): ModelFamily {
  if (c.family && c.family !== 'unknown') return c.family;
  const fromModel = detectModelFamily(c.modelId);
  if (fromModel !== 'unknown') return fromModel;
  return detectModelFamily(c.provider);
}

/**
 * Select an independent judge model prioritizing a different model family from the writer
 * to suppress LLM self-preference ("narcissism bias"). Gracefully degrades to
 * `single_model_blind_isolated` when only one model or same-family models are available.
 */
export function selectCrossFamilyJudgeModel(
  input: CrossFamilyJudgeRoutingInput,
): CrossFamilyJudgeRoutingResult {
  const writerFamily: ModelFamily = input.writerModel
    ? input.writerModel.family && input.writerModel.family !== 'unknown'
      ? input.writerModel.family
      : detectModelFamily(input.writerModel.modelId) !== 'unknown'
        ? detectModelFamily(input.writerModel.modelId)
        : detectModelFamily(input.writerModel.provider)
    : 'unknown';

  const candidates = input.availableModels.filter((m) => Boolean(m && m.modelId?.trim()));
  if (candidates.length === 0) {
    return {
      mode: 'single_model_blind_isolated',
      writerFamily,
      judgeFamily: writerFamily,
      selectedModel: null,
      isolatedBlindContext: true,
      reason: '未配置额外裁判模型，降级为单模型盲评隔离模式（仅正文+风格卡+校准标杆）。',
    };
  }

  const annotated = candidates.map((candidate, idx) => ({
    candidate,
    family: resolveCandidateFamily(candidate),
    priority: candidate.priority ?? 0,
    idx,
  }));

  const preferredOrder = input.preferredCrossFamilies ?? [];
  const rankCross = (family: ModelFamily): number => {
    const pos = preferredOrder.indexOf(family);
    return pos >= 0 ? preferredOrder.length - pos : 0;
  };

  const crossFamily = annotated.filter(
    (entry) =>
      writerFamily !== 'unknown' && entry.family !== 'unknown' && entry.family !== writerFamily,
  );

  if (crossFamily.length > 0) {
    crossFamily.sort(
      (a, b) =>
        rankCross(b.family) - rankCross(a.family) || b.priority - a.priority || a.idx - b.idx,
    );
    const chosen = crossFamily[0]!;
    return {
      mode: 'cross_family_blind',
      writerFamily,
      judgeFamily: chosen.family,
      selectedModel: chosen.candidate,
      isolatedBlindContext: true,
      reason: `已启用异源跨家族盲评裁判（写手=${writerFamily} → 裁判=${chosen.family}:${chosen.candidate.modelId}），剥离大纲与对话偏见。`,
    };
  }

  annotated.sort((a, b) => b.priority - a.priority || a.idx - b.idx);
  const fallback = annotated[0]!;
  return {
    mode: 'single_model_blind_isolated',
    writerFamily,
    judgeFamily: fallback.family,
    selectedModel: fallback.candidate,
    isolatedBlindContext: true,
    reason: `仅检测到单模型/同源家族（${fallback.family}:${fallback.candidate.modelId}），平滑降级为单模型盲评隔离模式（仅喂正文+风格卡+校准锚点，剥离大纲与作者对话偏见）。`,
  };
}

/**
 * Production convenience adapter: binds `ProseJudgeLlmRunner` onto `@closure/desktop-agent`'s
 * `generateOneShot` IPC seam (zero tool calls, strict single-round blind isolation).
 */
export function createIpcProseJudgeLlmRunner(options?: {
  abortSignal?: AbortSignal;
  sessionId?: string;
}): ProseJudgeLlmRunner {
  return async (req) => {
    const signal = options?.abortSignal ?? new AbortController().signal;
    const res = await generateOneShot(
      [
        {
          id: `prose-judge-${Date.now()}`,
          role: 'user',
          content: req.user,
          createdAt: Date.now(),
        },
      ],
      req.system,
      signal,
      {
        ...(req.model ? { modelRef: { keyId: req.model.keyId, modelId: req.model.modelId } } : {}),
        temperature: req.temperature ?? 0.1,
        taskType: `prose-${req.purpose}`,
        sessionId: options?.sessionId,
      },
    );
    return res.content;
  };
}
