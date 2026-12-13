import { z } from 'zod';
import {
  generateFallbackEntrySchema,
  generationPartSchema,
  imageInputSchema,
  modelRefSchema,
  thinkingControlSchema,
  thinkingLevelSchema,
} from './model-ref';
export {
  generateFallbackEntrySchema,
  generationPartSchema,
  imageInputSchema,
  modelRefSchema,
  thinkingControlSchema,
  thinkingLevelSchema,
} from './model-ref';

export const generationMessageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('system'), content: z.string() }),
  z.object({
    role: z.literal('user'),
    // Story 3.6 vision seam (D2): ONLY user messages accept multimodal parts —
    // both protocols' system messages do not support images, and assistant
    // messages remain text+toolCalls. The union is additive: every existing
    // string-content message parses unchanged (zero migration). The parts
    // array is `.min(1)` (P15): an empty array is not a message.
    content: z.union([z.string(), z.array(generationPartSchema).min(1)]),
  }),
  z.object({
    role: z.literal('assistant'),
    content: z.string(),
    toolCalls: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          arguments: z.string(),
        }),
      )
      .optional(),
    // Thinking adapters task (B block, design §5.2): historical reasoning
    // round-trip on REQUEST messages. `reasoning_content` keeps the
    // GLM/Kimi/DeepSeek ecosystem wire name (DeepSeek+tools and Kimi K3/k2.7
    // hard-require it back; GLM standard API ignores it — harmless);
    // `reasoningSignature` carries Anthropic's thinking-block signature, which
    // must round-trip verbatim in tool loops (missing signature → the protocol
    // layer skips the thinking block rather than forging one). Purely additive:
    // messages without them parse unchanged.
    reasoning_content: z.string().optional(),
    reasoningSignature: z.string().optional(),
  }),
  z.object({
    role: z.literal('tool'),
    toolCallId: z.string(),
    content: z.string(),
  }),
]);

/**
 * Normalized usage counters across providers.
 *
 * thinkingTokens / cacheReadTokens (09-12 agy provider, design §2): surfaced
 * by providers that report them (the Antigravity CLI event stream — per-turn
 * thinking + cache_read are signals even the HTTP paths do not return).
 * Purely additive optional fields; responses without them parse unchanged.
 */
export const generationUsageSchema = z
  .object({
    promptTokens: z.number().int().nonnegative().optional(),
    completionTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    thinkingTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
  })
  .partial();

export const generationFinishReasonSchema = z.enum([
  'stop',
  'length',
  'content_filter',
  'tool_use',
  'other',
]);

export const toolFunctionSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string(),
    description: z.string().optional(),
    parameters: z.unknown(),
  }),
});

export const toolCallResultSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.string(),
});

/**
 * Unified thinking-control vocabulary re-exported from `./model-ref`.
 */

/**
 * Dispatch lane for streaming liveness policy (dogfood R2 #7).
 * `dialogue` = interactive leader conversation (60s first-event window — the
 * T1 D2 default); `background` = child agents / chapter chains, where top-spec
 * thinking tasks legitimately produce no first SSE event for minutes (measured:
 * d4-pro + thinking max + ~10K-token prompt, 60s zero events; same-shaped
 * leader request streamed its first event at 13.5s). The protocol layer widens
 * the first-event window and allows ONE bounded non-streaming fallback on the
 * background lane only. Absent = `dialogue` semantics — byte-level zero
 * regression for every existing payload.
 */
export const generationLaneSchema = z.enum(['dialogue', 'background']);
export type GenerationLane = z.infer<typeof generationLaneSchema>;

export const textGenerationRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(generationMessageSchema).min(1),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  tools: z.array(toolFunctionSchema).optional(),
  // Thinking controls (thinking adapters task): absent = `auto` semantics —
  // nothing injected, vendor default applies. Purely additive, so every
  // existing request payload parses unchanged (zero behavior change).
  thinking: thinkingControlSchema.optional(),
  // Dispatch lane (dogfood R2 #7): see generationLaneSchema. Purely additive
  // optional field — payloads without it parse unchanged.
  lane: generationLaneSchema.optional(),
  /**
   * Session key (09-12 agy provider, design §2): identifies the LOGICAL
   * conversation this call belongs to, so session-capable providers (the
   * Antigravity CLI resident-session driver) can reuse a warm process and
   * send incremental turns instead of resending the full history. Absent
   * = single-shot cold path — per-call spawn, no resident state.
   * CR-13 (09-12 agy provider review batch): two-state discipline — '' is
   * normalized to ABSENT at parse (an assembly point leaking an empty string
   * must not be hard-rejected by min(1); same absent semantics as
   * lane/thinking above). Purely additive; payloads without it parse
   * unchanged.
   */
  sessionKey: z.optional(z.string().transform((v) => (v.length === 0 ? undefined : v))),
  /**
   * Task-model slot / pipeline label (09-12 usage-panel): which logical lane
   * this call belongs to for usage aggregation ('writer-draft' / 'decon' /
   * 'vision-relay' / 'doc-summary'…). Free value — no enum (the vocabulary
   * evolves with call sites; the ledger's task_type column is CHECK-free for
   * the same reason). Two-state discipline mirrors sessionKey (CR-13): '' from
   * a hand-built body normalizes to ABSENT, never hard-rejected. Purely
   * additive; payloads without it parse unchanged.
   */
  taskType: z.optional(z.string().transform((v) => (v.length === 0 ? undefined : v))),
  /**
   * Session id (C3.1 usage ledger): identifies the LOGICAL session this call
   * belongs to, threaded three hops (wire schema → agent body assembly →
   * protocol entry ctx normalization) mirroring `taskType`, so the ledger can
   * attribute cost per session (dialogue lane carries the leader session id;
   * chain/bridge lanes aggregate via `sessionKey` — dual-key query). Absent =
   * caller did not label (ledger column NULL). Two-state discipline mirrors
   * taskType (CR-13): '' from a hand-built body normalizes to ABSENT, never
   * hard-rejected. CR-7 (C3.1 review): normalization trims first — a
   * whitespace-only value also normalizes to ABSENT, and a padded value lands
   * trimmed (the ledger column never stores stray whitespace). Purely
   * additive; payloads without it parse unchanged.
   * Ledger-side failure-row token discipline is CR-18 v2 ("unknown then
   * ABSENT" — known usage on failed/abandoned attempts is recorded as-is,
   * never fabricated).
   */
  sessionId: z.optional(
    z.string().transform((v) => {
      const trimmed = v.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }),
  ),
  /**
   * MR-3 D5 original-scope correction (root 2026-10-06): explicit logical invocation
   * identity for native one-shot routing — {invocationKey, attempt}. The key is the
   * caller's STABLE subject/step anchor (may embed the caller's own revision marker
   * such as a content-rev); it is never derived from the full payload at the routing
   * boundary, so same-key payload drift surfaces as a native admission conflict rather
   * than a silent new id. attempt = explicit deliberate re-invocation counter
   * (repair/escalation bumps it; same conversation, same cumulative budget lineage).
   * Absent = the arrival declares no logical identity (ad-hoc call): each such call is
   * deliberately distinct (unique key, no dedup claim). Two-state discipline mirrors
   * sessionId; purely additive — payloads without it parse unchanged.
   */
  invocation: z.optional(
    z
      .object({
        invocationKey: z.string().min(1),
        attempt: z.number().int().min(1).optional(),
      })
      .transform((v) => {
        const key = v.invocationKey.trim();
        if (key.length === 0) return undefined;
        return { invocationKey: key, attempt: v.attempt ?? 1 };
      }),
  ),
  /**
   * Prompt-cache breakpoint flag (09-12 system stabilization, C batch / C3.4):
   * request-level directive for the protocol layer to attach explicit
   * Anthropic-style `cache_control: {type:'ephemeral'}` breakpoints — the
   * system tail block + the conversation-tail block (2 ≤ the official cap of
   * 4). Named same-root with the wire field (`cache_control`). Purely
   * additive optional boolean: absent/false keeps the wire body
   * byte-identical (zero regression). The OpenAI-compatible path reads it but
   * never acts (implicit prefix caching has no protocol field) and the
   * Antigravity CLI path carries its own mirror-based caching (flag inert
   * there).
   */
  cacheControl: z.boolean().optional(),
  /**
   * Wave 18C: Optional static prefix blocks (skills / methodology / world protocol)
   * consumed ONLY by Anthropic-compatible serializers when `cacheControl === true`
   * to attach `cache_control: { type: 'ephemeral' }` under the strict <= 4 total
   * breakpoint ceiling (system + tools + messages). Non-Anthropic protocols ignore it.
   */
  stablePrefixes: z
    .array(
      z.object({
        id: z.string().min(1),
        content: z.string().min(1),
        category: z
          .enum([
            'system_core',
            'world_protocol',
            'methodology',
            'skill',
            'pinned_context',
            'history_summary',
            'custom',
          ])
          .optional(),
        priority: z.number().finite().optional(),
        minChars: z.number().int().nonnegative().optional(),
        forceCache: z.boolean().optional(),
      }),
    )
    .max(32)
    .optional(),
});

export const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4;
export const DEFAULT_STABLE_PREFIX_MIN_CHARS = 512;

export const stablePrefixCategorySchema = z.enum([
  'system_core',
  'world_protocol',
  'methodology',
  'skill',
  'pinned_context',
  'history_summary',
  'custom',
]);
export type StablePrefixCategory = z.infer<typeof stablePrefixCategorySchema>;

export const stablePrefixBlockSchema = z.object({
  id: z.string().min(1),
  content: z.string().min(1),
  category: stablePrefixCategorySchema.optional(),
  priority: z.number().finite().optional(),
  minChars: z.number().int().nonnegative().optional(),
  forceCache: z.boolean().optional(),
});
export type StablePrefixBlockInput = z.infer<typeof stablePrefixBlockSchema>;

export interface AnthropicWireTextBlock {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral' };
}

const STABLE_PREFIX_CATEGORY_PRIORITY: Record<StablePrefixCategory, number> = {
  system_core: 100,
  world_protocol: 90,
  methodology: 80,
  skill: 70,
  pinned_context: 60,
  history_summary: 50,
  custom: 40,
};

function countCacheControlInArray(items: unknown): number {
  if (!Array.isArray(items)) return 0;
  let count = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { cache_control?: unknown; content?: unknown };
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
 * Counts every `cache_control` breakpoint across an Anthropic wire body
 * (`system` + `tools` + `messages`) so callers can enforce Anthropic's <= 4 ceiling.
 */
export function countAnthropicWireCacheBreakpoints(body: Record<string, unknown>): number {
  let count = 0;
  if (Array.isArray(body.system)) {
    count += countCacheControlInArray(body.system);
  }
  count += countCacheControlInArray(body.tools);
  count += countCacheControlInArray(body.messages);
  return count;
}

function extractAnthropicSystemText(system: unknown): string {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .map((part) => {
        if (
          part &&
          typeof part === 'object' &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

/**
 * Applies stable static prefix blocks onto an Anthropic-compatible wire body (`body.system`)
 * with deterministic priority + length allocation, accounting for ALL existing breakpoints in
 * `body.tools` and `body.messages` so total wire breakpoints NEVER exceed 4.
 *
 * Must ONLY be invoked in Anthropic-compatible protocol serializers.
 */
export function applyAnthropicStablePrefixesToWireBody(
  body: Record<string, unknown>,
  opts: {
    readonly stablePrefixes?: readonly StablePrefixBlockInput[];
    readonly cacheControl?: boolean;
    readonly maxBreakpoints?: number;
    readonly defaultMinChars?: number;
  },
): {
  readonly body: Record<string, unknown>;
  readonly totalBreakpoints: number;
  readonly breakpointIds: string[];
} {
  const hardCap = Math.max(
    0,
    Math.min(
      typeof opts.maxBreakpoints === 'number' && Number.isFinite(opts.maxBreakpoints)
        ? Math.trunc(opts.maxBreakpoints)
        : ANTHROPIC_MAX_CACHE_BREAKPOINTS,
      ANTHROPIC_MAX_CACHE_BREAKPOINTS,
    ),
  );
  const prefixes = (opts.stablePrefixes ?? []).filter(
    (b) =>
      typeof b.id === 'string' &&
      b.id.trim().length > 0 &&
      typeof b.content === 'string' &&
      b.content.trim().length > 0,
  );
  if (opts.cacheControl !== true || prefixes.length === 0) {
    return {
      body,
      totalBreakpoints: countAnthropicWireCacheBreakpoints(body),
      breakpointIds: [],
    };
  }

  const toolsBreakpoints = countCacheControlInArray(body.tools);
  const messagesBreakpoints = countCacheControlInArray(body.messages);
  const existingOutsideSystem = toolsBreakpoints + messagesBreakpoints;
  const availableSystemBudget = Math.max(0, hardCap - existingOutsideSystem);
  const defaultMinChars =
    typeof opts.defaultMinChars === 'number' && Number.isFinite(opts.defaultMinChars)
      ? Math.max(0, Math.trunc(opts.defaultMinChars))
      : DEFAULT_STABLE_PREFIX_MIN_CHARS;

  const baseSystemText = extractAnthropicSystemText(body.system);
  const deduped = new Map<string, StablePrefixBlockInput>();
  for (const p of prefixes) {
    deduped.set(p.id.trim(), p);
  }

  const orderedBlocks: Array<{
    id: string;
    content: string;
    priority: number;
    charLength: number;
    minChars: number;
    forceCache: boolean;
    order: number;
  }> = [];

  if (baseSystemText.trim().length > 0 && !deduped.has('__system_prompt__')) {
    orderedBlocks.push({
      id: '__system_prompt__',
      content: baseSystemText,
      priority: STABLE_PREFIX_CATEGORY_PRIORITY.system_core,
      charLength: baseSystemText.length,
      minChars: defaultMinChars,
      forceCache: false,
      order: 0,
    });
  }

  let seq = 1;
  for (const [id, p] of deduped) {
    const category: StablePrefixCategory = p.category ?? 'custom';
    const priority =
      typeof p.priority === 'number' && Number.isFinite(p.priority)
        ? p.priority
        : STABLE_PREFIX_CATEGORY_PRIORITY[category];
    const minChars =
      typeof p.minChars === 'number' && Number.isFinite(p.minChars) && p.minChars >= 0
        ? Math.trunc(p.minChars)
        : defaultMinChars;
    orderedBlocks.push({
      id,
      content: p.content,
      priority,
      charLength: p.content.length,
      minChars,
      forceCache: p.forceCache === true,
      order: seq++,
    });
  }

  const eligible = orderedBlocks.filter((b) => b.forceCache || b.charLength >= b.minChars);
  const ranked = [...eligible].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (b.charLength !== a.charLength) return b.charLength - a.charLength;
    if (a.order !== b.order) return a.order - b.order;
    return a.id.localeCompare(b.id);
  });

  const selectedIds = new Set(ranked.slice(0, availableSystemBudget).map((b) => b.id));
  const systemBlocks: AnthropicWireTextBlock[] = orderedBlocks.map((b) =>
    selectedIds.has(b.id)
      ? { type: 'text', text: b.content, cache_control: { type: 'ephemeral' } }
      : { type: 'text', text: b.content },
  );

  body.system = systemBlocks;

  // Defensive hard-cap invariant: if tools + messages alone already exceeded hardCap, trim oldest message breakpoints
  let total = countAnthropicWireCacheBreakpoints(body);
  if (total > hardCap && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (total <= hardCap) break;
      if (!msg || typeof msg !== 'object') continue;
      const rec = msg as { cache_control?: unknown; content?: unknown };
      if (rec.cache_control !== undefined) {
        delete rec.cache_control;
        total -= 1;
      }
      if (Array.isArray(rec.content)) {
        for (const part of rec.content) {
          if (total <= hardCap) break;
          if (
            part &&
            typeof part === 'object' &&
            (part as { cache_control?: unknown }).cache_control !== undefined
          ) {
            delete (part as { cache_control?: unknown }).cache_control;
            total -= 1;
          }
        }
      }
    }
  }

  return {
    body,
    totalBreakpoints: countAnthropicWireCacheBreakpoints(body),
    breakpointIds: orderedBlocks.filter((b) => selectedIds.has(b.id)).map((b) => b.id),
  };
}

/**
 * ONE fallback-trace record (09-12 子2 fallback chains, design §4): the model a
 * failed attempt targeted plus the classified failure reason. Carried on
 * responses ONLY when a fallback actually happened (two-state `.min(1)`).
 */
export const fallbackTraceEntrySchema = modelRefSchema.extend({
  reason: z.string(),
});

export const textGenerationResponseSchema = z.object({
  model: z.string(),
  text: z.string(),
  // Dogfood T1 #27②: aggregated reasoning / chain-of-thought text when the
  // provider surfaces one (Anthropic thinking blocks; OpenAI-compatible
  // `<think>` sections). Purely additive — responses without it parse
  // unchanged, and non-reasoning providers simply never populate it.
  reasoning: z.string().optional(),
  // Thinking adapters task (B block): Anthropic attaches a `signature` to
  // thinking blocks (streaming `signature_delta`) that MUST round-trip
  // verbatim in tool loops. Captured here alongside `reasoning` — purely
  // additive; non-Anthropic providers never populate it.
  reasoningSignature: z.string().optional(),
  finishReason: generationFinishReasonSchema.optional(),
  usage: generationUsageSchema.optional(),
  toolCalls: z.array(toolCallResultSchema).optional(),
  /**
   * The model that actually served this response (09-12 子2 fallback chains):
   * the gateway annotates the RESOLVED identity ({keyId, modelId} of whichever
   * chain entry succeeded — never the request ref, which is the {default,
   * default} sentinel under auto-pick), so the terminal state can label the
   * real model after a fallback switch. ABSENT = no fallback machinery ran.
   */
  modelRef: modelRefSchema.optional(),
  /** Wave A1 (M-P1-06): 触发安全拒答二次兜底调用时显式透出，防止用户对二次计费与切模无感知。 */
  safetyFallbackUsed: z.boolean().optional(),
  /** 实际承接响应的 keyId（安全兜底或回退切模时透出）。 */
  keyId: z.string().min(1).optional(),
  /**
   * Per-failed-attempt records, present ONLY when at least one fallback switch
   * happened (two-state `.min(1)` — an empty array is rejected). Purely
   * additive: responses without it parse unchanged.
   */
  fallbackTrace: z.array(fallbackTraceEntrySchema).min(1).optional(),
});

export const imageGenerationRequestSchema = z.object({
  model: z.string().min(1),
  prompt: z.string().min(1),
  n: z.number().int().positive().optional(),
  size: z.string().optional(),
  quality: z.string().optional(),
  image: imageInputSchema.optional(),
  mask: imageInputSchema.optional(),
  background: z.string().optional(),
  outputFormat: z.string().optional(),
});

export const imageGenerationResponseSchema = z.object({
  model: z.string(),
  images: z.array(
    z.object({
      b64Json: z.string().optional(),
      url: z.string().optional(),
      mimeType: z.string().optional(),
      dataUrl: z.string().optional(),
      revisedPrompt: z.string().optional(),
    }),
  ),
});

/**
 * ONE wire-form fallback entry (09-12 子2 fallback chains, design §4): the
 * next chain candidate as `{ref, thinking}` — `thinking` here is the
 * NORMALIZED ThinkingControl (the agent-side assignmentThinkingControl
 * projection of the slot entry's thinking/thinkingCustom pair), not the raw
 * slot fields. Single source for the gateway loop's per-attempt model/thinking
 * overwrite.
 */
// generateFallbackEntrySchema re-exported from ./model-ref.

/**
 * ONE model switch on a fallback chain (09-12 子2 fallback chains, design §7;
 * CR-15 形态单源). The gateway loop surfaces this via onFallback every time the
 * chain advances off a failed attempt; agent assembly points turn it into the
 * additive 'model-fallback' runtime / child / chain events (agent-side
 * `ModelFallbackEventData` extends this with the chain-lane nodeId/role), and
 * the gateway always mirrors a logger.warn (shell direct-call faces with no
 * onFallback rely on the log line). `reason` carries the SAME string the
 * terminal fallbackTrace records: a `kind: detail` summary from
 * classifyGenerationFailure, or a `config:` / `image:` prefixed pre-flight
 * failure summary.
 */
export interface ModelFallbackSwitchEvent {
  /**
   * The model that failed. Resolved identity when resolution succeeded; the
   * requested entry ref when it did not (config: failures — under auto-pick
   * this may be the {default,default} sentinel).
   */
  from: { keyId: string; modelId: string };
  /** The chain entry taking over (its configured ref). */
  to: { keyId: string; modelId: string };
  /** Classified failure summary (`kind: detail` / `config: …` / `image: …`). */
  reason: string;
  /** 1-based index of the FAILED attempt. */
  attempt: number;
}

export const generateTextPayloadSchema = z.object({
  ref: modelRefSchema,
  request: textGenerationRequestSchema,
  /** Ordered fallback chain behind `ref` (empty `[]` rejected). */
  fallbacks: z.array(generateFallbackEntrySchema).min(1).optional(),
  targetChapterId: z.string().min(1).optional(),
  tavernBypass: z.boolean().optional(),
});

export const generateImagePayloadSchema = z.object({
  ref: modelRefSchema,
  request: imageGenerationRequestSchema,
});

// ── Embeddings (OpenAI /v1/embeddings compatible) ──
//
// Embeddings are ALWAYS served in OpenAI /v1/embeddings format (Anthropic has no
// embeddings endpoint; every embed endpoint — including self-hosted/localhost —
// serves this shape). So unlike generateText (which forks for
// anthropic-compatible), embed is single-path and does NOT branch on
// model.protocol. `model` is injected from the resolved ModelRef at the protocol
// layer, so the request only carries `input`.
//
// `input` is the batch (an array) — one call embeds many texts; OpenAI returns
// `data[]` in input order, which the protocol layer preserves.
//
// VS1 deviation note: design §3 sketched generateEmbedding returning bare
// number[][]. We return the richer EmbeddingResponse instead (strict superset —
// the 阶段3 indexer just reads .embeddings). Rationale: ADR-12 cost ledger needs
// usage + model provenance; mirrors generateText's rich TextGenerationResponse.
//
// Forward-compat NOT in VS1: MRL models accept a `dimensions` param for shorter
// embeddings. Intentionally omitted — truncation requires renormalization under
// cosine distance (research/embedding-model-swap-compatibility-2026-07-23.md
// §2.5), out of scope for VS1's Path B (native dim, no truncation).
export const embeddingRequestSchema = z.object({
  input: z.array(z.string().min(1)).min(1),
});

export const embeddingResponseSchema = z.object({
  model: z.string(),
  embeddings: z.array(z.array(z.number())),
  usage: z
    .object({
      promptTokens: z.number().int().nonnegative().optional(),
      totalTokens: z.number().int().nonnegative().optional(),
    })
    .partial()
    .optional(),
});

export const generateEmbeddingPayloadSchema = z.object({
  ref: modelRefSchema,
  request: embeddingRequestSchema,
});

export type GenerationMessage = z.infer<typeof generationMessageSchema>;
export type GenerationPart = z.infer<typeof generationPartSchema>;
export type GenerationUsage = z.infer<typeof generationUsageSchema>;
export type GenerationFinishReason = z.infer<typeof generationFinishReasonSchema>;
export type ImageInput = z.infer<typeof imageInputSchema>;
export type TextGenerationRequest = z.infer<typeof textGenerationRequestSchema>;
export type TextGenerationResponse = z.infer<typeof textGenerationResponseSchema>;
export type ImageGenerationRequest = z.infer<typeof imageGenerationRequestSchema>;
export type ImageGenerationResponse = z.infer<typeof imageGenerationResponseSchema>;
export type EmbeddingRequest = z.infer<typeof embeddingRequestSchema>;
export type EmbeddingResponse = z.infer<typeof embeddingResponseSchema>;
export type ToolFunction = z.infer<typeof toolFunctionSchema>;
export type ToolCallResult = z.infer<typeof toolCallResultSchema>;
export type GenerateFallbackEntry = z.infer<typeof generateFallbackEntrySchema>;
export type FallbackTraceEntry = z.infer<typeof fallbackTraceEntrySchema>;
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;
export type ThinkingControl = z.infer<typeof thinkingControlSchema>;
/**
 * The selectable unified tiers — the full level vocabulary minus `auto`
 * (a non-policy) and `custom` (free-form, carried in `custom`). This is what
 * THINKING_PROFILES.levels and mapLevel operate on.
 */
export type UnifiedLevel = Exclude<ThinkingLevel, 'auto' | 'custom'>;
