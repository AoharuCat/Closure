import { z } from 'zod';
import { isCliProtocol } from './cliBridge';
import { googleConnectionSchema, isGoogleProtocol, type GoogleConnection } from './google';
import { modelRefSchema } from './model-ref';
import { decisionConnectionSchema, type DecisionConnection } from './decision';
import {
  enhancedGenerationConfigSchema,
  enhancedGenerationConfigIssues,
  enhancedModelAssignmentSchema,
  providerTagSchema,
} from './enhancedGeneration';
import { decisionRoutingConfigSchema, decisionRoutingConfigIssues } from './decisionRouting';
import { usageCurrencySchema, usagePriceComponentsSchema } from './usage';

// `rerank` is the cross-encoder rerank capability (Story 2.1 KB retrieval stage).
// A model whose capability === 'rerank' is auto-detected by resolveRerankModel
// (mirror of embedding auto-detect). Adding the value is backward-compatible:
// existing configs (text/image/video/embedding) still parse unchanged.
export const modelCapabilitySchema = z.enum([
  'text',
  'image',
  'video',
  'embedding',
  'rerank',
  'decision',
]);
/**
 * Third member `antigravity-cli` (09-12 agy provider, design §2): the key is a
 * CLI-form provider — no baseUrl/apiKey, `cliExecutable` instead. Existing
 * HTTP keys parse unchanged (enum addition is backward-compatible); the
 * form-mutual-exclusion lives on the entry/save faces (see apiKeyEntrySchema).
 */
export const modelProtocolSchema = z.enum([
  'openai-compatible',
  'anthropic-compatible',
  'openai-chatgpt',
  'google-generative-ai',
  'google-vertex',
  'google-studio',
  'antigravity-cli',
  'codex-cli',
  'claude-code-cli',
]);

/**
 * Vendor thinking-control capability kinds (thinking adapters task,
 * 2026-08-25). The kind fixes WHAT request-side controls a model family
 * accepts (off legality, effort tiers vs bare switch, numeric budget) — it is
 * derived from the modelId via the registry pattern table. The per-slot
 * POLICY (which level a pipeline stage uses) is user state in the taskModels
 * sidecar (slotAssignmentSchema), never here. The unified-level → vendor
 * parameter translation per kind lives in model-thinking-profiles.ts (single
 * source shared by both protocol paths).
 */
export const thinkingKindSchema = z.enum([
  // GLM (research A §1)
  'glm-forced-effort', // 5.3: thinking always on (off → error); reasoning_effort low/high/max (medium→high)
  'glm-forced-basic', // 4.7 / 4.5V: thinking always on; no effort field
  'glm-dynamic-effort', // 5.2: on/off; full effort set with vendor mapping (none/minimal→stop, medium→high, xhigh→max)
  'glm-dynamic-basic', // 5.1 / 5 / 5-Turbo / 4.6 + older fallback: on/off switch only
  // Kimi (research A §2)
  'kimi-k3', // always-on + effort low/high/max; max_completion_tokens param name; temperature not modifiable
  'kimi-k2', // k2.5/k2.6: on/off; no effort; temperature not modifiable
  'kimi-k27-forced', // CR-009: k2.7 (incl. -code/-code-highspeed): thinking.type 'enabled' ONLY (disabled errors); no effort; Preserved always on (keep defaults to 'all') → round-trip required; temperature not modifiable
  // DeepSeek (research A §4)
  'deepseek-v4', // on/off; effort low/high/max (medium→high); sampling params silently ignored
  // Claude (research A §5)
  'claude-forced', // Fable/Mythos 5: adaptive only, off → 400; effort low~max
  'claude-5', // Opus/Sonnet 5: adaptive; off legal
  'claude-4x', // 4.6/4.7/4.8: adaptive; omitting thinking = off
  'claude-budget', // 4.5/3.7: legacy enabled + budget_tokens
  // Gemini (research A §3)
  'gemini', // compat-endpoint passthrough unverified — v1 injects nothing, expectation management only
  // OpenAI-compatible reference (research A §6)
  'openai-o', // o-series: always thinks, off illegal, Chat returns no reasoning content
  'gpt5', // gpt-5 family: off→effort 'none' (5.1+; gpt-5 may 400 → param-strip retry backstop)
]);

/**
 * Official per-model context window / output ceiling (research C theme 2,
 * 2026-08-25 vendor docs). Optional everywhere it appears: unknown models
 * fall back to the protocol-layer guardrail instead of this table. Unit
 * convention: exact decimals where the vendor publishes them (OpenAI), binary
 * K/M shorthand otherwise (Gemini/Kimi publish binary figures) — a slight
 * over-shoot on the cap is covered by the existing cap-rejection retry.
 */
export const modelLimitsSchema = z.object({
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
});

/**
 * Task-oriented routing slots (C3.2): which pipeline stage a model override
 * targets (writer self-check / writer draft / review judges / extraction /
 * dispatch / dialogue). One record (`ModelConfig.taskModels`) covers all
 * slots — adding a slot later (e.g. multi-reader fan-out once built) is an
 * enum-member change that keeps existing configs parsing unchanged. Naming
 * deliberately avoids `routeKey` (collides with the chain-tail route-agent /
 * route_decision review semantics).
 *
 * 09-13 chain-flow restructure R1b — review-lineage fine slots: the coarse
 * `review-judge` is refined into four audit stages (`plan-review` = brief
 * reviewer / `multi-review` = the multi-dimension readthrough family /
 * `route-judge` = chain-tail route decision + gray-zone adjudicator /
 * `revision-guard` = meaning-preservation gate). Rationale (user decision
 * 2026-09-13): heterogeneous review — different models carry training- and
 * post-training-correlated blind spots, so letting each audit stage run on a
 * DIFFERENT model cross-examines the text from uncorrelated perspectives and
 * finds more gaps. `review-judge` stays as the COMPAT FALLBACK slot: a fine
 * slot left unconfigured resolves through it before the provider auto-pick
 * (the single fallback chain lives in the agent runtime's taskModelRouting).
 * Pure enum-member addition — old sidecar configs parse unchanged, and the
 * disk read side iterates these options, so the new members' keys are picked
 * up with zero read-path changes.
 */
export const taskModelSlotSchema = z.enum([
  'writer-selfcheck',
  'writer-draft',
  'review-judge',
  // ── review-lineage fine slots (09-13 R1b; unconfigured → review-judge) ──
  'plan-review',
  'multi-review',
  'route-judge',
  'revision-guard',
  'extraction',
  'dispatch',
  'dialogue',
]);
export type TaskModelSlot = z.infer<typeof taskModelSlotSchema>;

/**
 * ONE fallback-chain entry (task-model fallback chains, 09-12 子2 design §2):
 * the slot-assignment shape minus `fallbacks` itself — a model ref plus its own
 * optional thinking policy. Deliberately NON-recursive (a chain entry never
 * carries its own chain). Exported because it is the element schema of
 * `slotAssignmentSchema.fallbacks` and the shared-contract single source for
 * the UI chain editor + the configIpc sidecar read/write of
 * `slot.fallbacks.N.*` keys.
 */
export const slotFallbackEntrySchema = enhancedModelAssignmentSchema;

/**
 * Task-slot assignment (thinking adapters task): the model ref PLUS the
 * optional thinking policy for the slot. The policy follows the assignment as
 * a whole — the selfcheck soft-fallback (`selfcheck ?? draft`) takes the
 * complete assignment, never a selfcheck-model + draft-policy hybrid.
 * `thinking` deliberately has no `custom` member: a non-empty `thinkingCustom`
 * string means level=custom (vendor-native tier name or numeric budget,
 * validated against THINKING_PROFILES before anything is sent). Both fields
 * are optional, so existing ref-only sidecar values parse unchanged.
 *
 * `fallbacks` (09-12 子2): ordered user-configured fallback chain behind the
 * slot's primary model. Two-state contract (interface-contracts): ABSENT = no
 * chain / length ≥ 1 = chain — an empty `[]` belongs to neither state and is
 * REJECTED (`.min(1)`). Zero default chains, zero injection: a chain exists
 * only when the user wrote one. NO refine/superRefine may ever sit on this
 * schema — ZodEffects would sever the `.extend` derivation chain and break
 * configIpc's `slotAssignmentSchema.shape.thinking` read; duplicate entries
 * are tolerated read-side (warn + drop) instead.
 */
export const slotAssignmentSchema = slotFallbackEntrySchema.extend({
  fallbacks: z.array(slotFallbackEntrySchema).min(1).optional(),
  /**
   * RUNTIME-ONLY derived fields injected by `enrichSlotAssignment` (never persisted):
   * `contextWindowTokens` from key-level `models[].defaults.contextWindow`;
   * `protocol` from the resolved key's protocol (e.g. `antigravity-cli`, `openai-compatible`).
   */
  contextWindowTokens: z.number().int().positive().optional(),
  protocol: z.string().optional(),
});

/**
 * The taskModels record shape as its own export (C3.2 W2 多套预设): consumed by
 * modelConfigSchema / modelConfigSaveSchema below AND re-used by the shell's
 * apply-preset path as the loud gate for preset snapshots — one schema, zero
 * second copies (and no zod import needed outside this package).
 */
export const taskModelRecordSchema = z.partialRecord(taskModelSlotSchema, slotAssignmentSchema);

/* ── 9.8 创作模式 W1（design §1.2）：模型池（多样性选模的配置面）──
 *
 * 调和论点（2026-08-21 决策 6dc39ac3，三处显式记档之一）：本面 = 编排参数/池配置
 * （多样性目的——议会多模型讨论的真不同），**非第二用户控制面**——该决策消灭的是
 * 工作台 per-session 模型选择器；per-call modelRef 在 wire 上的流动从未被禁（dialogue /
 * yaml 派发 / 链节点三车道装配点一直在产）。池配置单源于 task-models sidecar（设置页
 * 编辑），消费端 = agent 派发参数 `options.modelOverride`（显式 ref 或 `pool:<名>`）。
 */

/**
 * Pool name charset: letters (any script — CJK pool names are first-class),
 * digits, `_` and `-`. The name rides flat sidecar keys (`pools.<name>.N.keyId`)
 * — dots/colons would break flat-key round-tripping, whitespace/# would collide
 * with YAML line/comment syntax. 1–64 chars.
 */
export const taskModelPoolNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N}_-]+$/u, {
    message: 'pool name may only use letters (any script), digits, _ and -',
  });

/**
 * One pool member: a bare `{keyId, modelId}` reference to an EXISTING key
 * config's model — never a redefinition (no protocol/baseUrl/policy rides here;
 * identity + resolution stay with the key files). Same shape family as
 * slotAssignmentSchema's flat ref (modelRefSchema), minus the slot-only policy
 * fields: a pool exists for DIVERSITY, the thinking policy follows the agent's
 * own slot semantics, not per-member.
 */
export const taskModelPoolEntrySchema = modelRefSchema;

/**
 * A pool: ≥1 member refs. Two-state contract (interface-contracts): ABSENT =
 * pool doesn't exist / ≥1 refs = pool — an empty `[]` belongs to neither state
 * and is REJECTED (`.min(1)`), mirroring slotAssignmentSchema.fallbacks. No
 * upper bound: the council concurrency cap (N≤3) is a protocol discipline, not
 * a schema constraint.
 */
export const taskModelPoolSchema = z.array(taskModelPoolEntrySchema).min(1);

/** The `pools` record: user-named pools → member refs. */
export const taskModelPoolRecordSchema = z.record(taskModelPoolNameSchema, taskModelPoolSchema);

/**
 * Recursive JSON value (09-12 子3, design §2 #2): string / number / boolean /
 * null / array / record. Backs `extraBody` — an arbitrary JSON attachment
 * payload whose keys/values come from disk (YAML/JSON), so the lazy recursion
 * cannot cycle (no function/undefined shapes exist there; zod rejects them).
 */
const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

/**
 * Per-model default call parameters (09-12 子3, design §2 #2): the sampling
 * family + window family, all optional. Numeric domains follow OpenAI's
 * official ranges (top_p 0-1, both penalties -2..2, temperature 0-2) — the
 * widest documented superset for OpenAI-compatible endpoints. The domains
 * below are THE single source (CR-7 09-12 子3 CR 批): the schema constraints,
 * the settings-page preflight (findKeyDraftIssue) and the lenient disk read
 * all derive from MODEL_DEFAULT_RANGES — hand-copying range literals anywhere
 * else is forbidden. An EMPTY object
 * is REJECTED (refine): `defaults` is a two-state field (ABSENT = no defaults /
 * ≥1 key = defaults) and `{}` belongs to neither state (same discipline as the
 * optional-array `.min(1)` contract). `contextWindow`/`maxOutputTokens`
 * override the registry limits per-field (see resolveModelInfoWithDefaults).
 */
export const MODEL_DEFAULT_RANGES = {
  temperature: { min: 0, max: 2, integer: false },
  topP: { min: 0, max: 1, integer: false },
  frequencyPenalty: { min: -2, max: 2, integer: false },
  presencePenalty: { min: -2, max: 2, integer: false },
  contextWindow: { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true },
  maxOutputTokens: { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true },
} as const satisfies Record<string, { min: number; max: number; integer: boolean }>;

export const modelDefaultsSchema = z
  .object({
    temperature: z
      .number()
      .min(MODEL_DEFAULT_RANGES.temperature.min)
      .max(MODEL_DEFAULT_RANGES.temperature.max)
      .optional(),
    topP: z
      .number()
      .min(MODEL_DEFAULT_RANGES.topP.min)
      .max(MODEL_DEFAULT_RANGES.topP.max)
      .optional(),
    frequencyPenalty: z
      .number()
      .min(MODEL_DEFAULT_RANGES.frequencyPenalty.min)
      .max(MODEL_DEFAULT_RANGES.frequencyPenalty.max)
      .optional(),
    presencePenalty: z
      .number()
      .min(MODEL_DEFAULT_RANGES.presencePenalty.min)
      .max(MODEL_DEFAULT_RANGES.presencePenalty.max)
      .optional(),
    contextWindow: z.number().int().min(MODEL_DEFAULT_RANGES.contextWindow.min).optional(),
    maxOutputTokens: z.number().int().min(MODEL_DEFAULT_RANGES.maxOutputTokens.min).optional(),
    /** Author declaration, not transport qualification or tested entitlement. Absent uses central metadata. */
    vision: z.boolean().optional(),
  })
  .refine((defaults) => Object.keys(defaults).length > 0, {
    message:
      'defaults must carry at least one field — an empty object has no semantics (ABSENT = no defaults)',
  });

/**
 * Legacy prices remain optional per-1M token numbers. Explicit mixed-unit
 * components carry their currency and cannot coexist with the legacy face.
 * These are configured prices, never evidence of a paid charge.
 */
export const MODEL_PRICING_RANGE = { min: 0, max: Number.MAX_SAFE_INTEGER } as const;

/**
 * Per-key timeout window bounds (CR-7 09-12 子3 CR 批), single source for the
 * schema constraint, the settings-page preflight and the lenient disk read.
 * Upper bound 86400 (one day): the timeout is an abort window for a hung
 * first event — an unbounded value turns into a multi-day dead wait, never a
 * feature.
 */
export const KEY_TIMEOUT_SECONDS_RANGE = { min: 1, max: 86_400 } as const;

export const pricingSchema = z
  .object({
    inputPerMillion: z.number().min(MODEL_PRICING_RANGE.min).finite().optional(),
    outputPerMillion: z.number().min(MODEL_PRICING_RANGE.min).finite().optional(),
    cachedInputPerMillion: z.number().min(MODEL_PRICING_RANGE.min).finite().optional(),
    currency: usageCurrencySchema.optional(),
    /** Explicit mixed-unit pricing; legacy token fields remain readable. */
    components: usagePriceComponentsSchema.optional(),
  })
  .superRefine((pricing, ctx) => {
    if (pricing.components && !pricing.currency)
      ctx.addIssue({
        code: 'custom',
        path: ['currency'],
        message: 'Mixed-unit pricing requires an explicit currency',
      });
    if (
      pricing.components &&
      (pricing.inputPerMillion !== undefined ||
        pricing.outputPerMillion !== undefined ||
        pricing.cachedInputPerMillion !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['components'],
        message: 'Use mixed-unit components or legacy token prices, never double-price both',
      });
    }
  });

export const discoveredModelSchema = z.object({
  id: z.string().min(1),
  capability: modelCapabilitySchema,
  /** Explicit image-only wire format. Absence retains the existing OpenAI images path. */
  imageApi: z.literal('novelai').optional(),
  alias: z.string().min(1),
  enabled: z.boolean(),
  /**
   * Per-model default call parameters (09-12 子3) — see modelDefaultsSchema.
   * Priority chain: request-level explicit > per-model defaults > protocol-layer
   * fallback. CLI keys may carry contextWindow and an output cap qualified at dispatch by provider capability.
   */
  defaults: modelDefaultsSchema.optional(),
  /**
   * Arbitrary JSON request-body attachment (09-12 子3): vendor long-tail
   * parameter escape hatch (safe_prompt / min_p / gateway-private params),
   * deep-merged at both protocol body-assembly tails — same-named extraBody
   * values override the protocol-layer defaults (user-explicit wins). Forms
   * the "headers + body" dual escape hatch with the key-level customHeaders.
   */
  extraBody: z.record(z.string(), jsonValueSchema).optional(),
  /** Per-model pricing metadata (09-12 子3) — see pricingSchema. Not consumed by the protocol layer. */
  pricing: pricingSchema.optional(),
});

/**
 * Custom-header NAME vocabulary (09-12 子3 HTTP provider params, design §2 #1):
 * the HTTP header token subset `[A-Za-z0-9-_]+` (CR-17: `_` is RFC 7230-legal
 * token syntax — real-world names like `X-Ivado_Tenant` use it). The dot/space
 * exclusion is not cosmetic — the per-key config file is flat YAML with dotted
 * keys, so a name containing `.` would make `headers.<Name>` ambiguous to
 * re-parse; actual gateway header names (HTTP-Referer, X-Route-*, X-Api-Token …)
 * all fit the token charset. Wire-serialization-critical headers (content-type /
 * content-length / accept / host) are banned separately on the form refine —
 * by VALUE comparison after lowercasing, not by this regex.
 */
export const customHeaderNameSchema = z.string().regex(/^[A-Za-z0-9-_]+$/);

/**
 * Custom-header VALUE face (09-12 子3 review CR-17): a value carrying CR/LF
 * (or any C0/DEL control char) makes undici's Headers.set THROW at request
 * time — the whole key's every request dies on the wire. Reject at save/parse
 * time instead. The 8192-char cap mirrors common server header-size limits
 * (a runaway paste should fail loudly here, not as a 431 on every request).
 */
export const customHeaderValueSchema = z
  .string()
  .max(8192, { message: 'custom header values are capped at 8192 characters' })
  // 控制字符本身就是这里的拒收对象（C0+DEL）；转义形式书写避免源文件夹带原始控制字节。
  // eslint-disable-next-line no-control-regex
  .refine((value) => !/[\u0000-\u001F\u007F]/.test(value), {
    message:
      'custom header values must not contain control characters (CR/LF corrupt the wire format)',
  });

/**
 * Provider key shape (09-12 agy provider, design §2): baseUrl/apiKey are
 * optional at the BASE level so the CLI form (`antigravity-cli` ⇒
 * cliExecutable only) can parse — the HTTP requirement is enforced by the
 * form-mutual-exclusion refine on the entry/save faces (apiKeyEntrySchema /
 * modelConfigSaveSchema), NOT here (a superRefine on this base would produce
 * ZodEffects and sever the `.extend` derivation chain below).
 *
 * Transport-face fields (09-12 子3, design §2 #1) sit additively after
 * `cliExecutable`, all optional WITHOUT `.default()` — an old config parses to
 * the field ABSENT (never a materialized default), and every consumer treats
 * ABSENT as "off/inherit the lane default" (registry-derived-fields ABSENT
 * discipline). `streamingDisabled`/`verifySsl`: ABSENT = false (streaming
 * allowed / certificate verification ON). CLI keys may not carry
 * customHeaders/timeoutSeconds/streamingDisabled (form refine rejects — no
 * HTTP request face); verifySsl is tolerated as meaningless-but-harmless.
 */
export const apiKeyConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  protocol: modelProtocolSchema.default('openai-compatible'),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().optional(),
  google: googleConnectionSchema.optional(),
  /** Dedicated decision backend; authentication reuses this key's protected apiKey. */
  decision: decisionConnectionSchema.optional(),
  /** User declaration only, never inferred from model names or vendor responses. */
  providerTag: providerTagSchema.optional(),
  /** Optional CLI installation override. Absent selects the provider's current installation; a nonempty path is explicit. */
  cliExecutable: z.string().trim().min(1).optional(),
  cliConfigRef: z.string().trim().min(1).optional(),
  /** Custom request headers sent with EVERY request of this key (both protocol paths). Same-name overrides built-ins. Value face rejects control chars + oversize (CR-17 — Headers.set would throw on the wire). */
  customHeaders: z.record(customHeaderNameSchema, customHeaderValueSchema).optional(),
  /**
   * D3 客户端标识（parent research/d3-model-gateway-client-identity-2026-10-04.md）：
   * 该 HTTP 连接出站 User-Agent 槽的标识选择——'pi-default' = 固定 Pi AI 适配器默认
   * 标识（`pi (<platform> <release>; <arch>)`，与 pinned pi-ai getPiUserAgent 同格式，
   * 不编造 Pi Coding Agent 版本）；'closure' = `Closure/<appVersion> (Pi AI/<piVersion>;
   * <platform> <release>; <arch>)`。该连接下的模型继承设置；显式 customHeaders 的
   * User-Agent（大小写不敏感）仍按既有优先级覆盖所选标识。ABSENT（旧配置）= 沿用适配器
   * 默认行为（不注入 UA、不批量改写旧配置）；CLI 键无 HTTP 面（form refine 拒）。选择
   * 标识不等于服务商套餐准入，也不改写 OAuth/CLI 专用身份。
   */
  clientIdentity: z.enum(['pi-default', 'closure']).optional(),
  /** Per-key first-event/connect window override in SECONDS — replaces the lane default (60s/240s); disposition logic unchanged. Bounded above by KEY_TIMEOUT_SECONDS_RANGE (CR-7: an unbounded timeout is a multi-day abort window). */
  timeoutSeconds: z
    .number()
    .int()
    .min(KEY_TIMEOUT_SECONDS_RANGE.min)
    .max(KEY_TIMEOUT_SECONDS_RANGE.max)
    .optional(),
  /** SSE fuse for broken gateways: when true the shell gateway short-circuits to the non-streaming path. */
  streamingDisabled: z.boolean().optional(),
  /** Skip TLS certificate verification for this key's requests (per-key undici dispatcher; default off = verify ON). */
  verifySsl: z.boolean().optional(),
  /* Non-sensitive user declaration: this HTTP-compatible connection is a self-hosted/local service. ABSENT = not declared; rejected on Google-native/ChatGPT-plan/CLI protocols by apiKeyFormRefine. */ localService:
    z.boolean().optional(),
});

/**
 * D3 Client identity enum vocabulary — exported so the shell gateway and the
 * settings UI judge/dropdown the SAME two values the schema accepts (no
 * hand-copied literal lists drifting from the zod face). `pi-default` / `closure`
 * semantics: see the clientIdentity field doc above.
 */
export const CLIENT_IDENTITY_VALUES = ['pi-default', 'closure'] as const;
export type ClientIdentitySetting = (typeof CLIENT_IDENTITY_VALUES)[number];

/**
 * Pure object shape of an api-key entry (the extend base for the strict/save
 * parse faces). Kept refinement-free on purpose — see apiKeyConfigSchema.
 */
const apiKeyEntryObjectSchema = apiKeyConfigSchema.extend({
  models: z.array(discoveredModelSchema),
});

type ApiKeyFormShape = {
  protocol: ModelProtocol;
  baseUrl?: unknown;
  apiKey?: unknown;
  google?: GoogleConnection;
  decision?: DecisionConnection;
  cliExecutable?: unknown;
  cliConfigRef?: unknown;
  /** 子3 transport face (form-narrowed manually — superRefine sees the already-parsed object). */
  customHeaders?: unknown;
  /** D3 客户端标识（HTTP 连接 User-Agent 槽；CLI 键无 HTTP 面拒收）。 */
  clientIdentity?: unknown;
  timeoutSeconds?: unknown;
  streamingDisabled?: unknown;
  verifySsl?: unknown;
  localService?: unknown;
  models?: unknown;
};

/**
 * Wire-serialization-critical headers (09-12 子3, design §2 #3 ①): overriding
 * any of these breaks the request itself (postJson/postSse set content-type/
 * accept; fetch derives content-length/host) — reject loudly at save time
 * instead of silently corrupting every request of the key. Compared lowercase
 * (header names are case-insensitive). EXPORTED (CR-3 09-12 子3 CR 批) so the
 * lenient configIpc disk-read face judges blocked names against the SAME
 * constant set as the save face (a hand-edited `headers.Authorization:` must
 * not ride into every request with zero filtering and zero logging).
 */
export const BLOCKED_CUSTOM_HEADER_NAMES = new Set([
  'content-type',
  'content-length',
  'accept',
  'host',
]);

/** 子3 ① — applies to BOTH protocol forms: no overriding wire-serialization headers. */
function rejectBlockedCustomHeaders(entry: ApiKeyFormShape, ctx: z.RefinementCtx): void {
  if (typeof entry.customHeaders !== 'object' || entry.customHeaders === null) return;
  for (const name of Object.keys(entry.customHeaders)) {
    if (BLOCKED_CUSTOM_HEADER_NAMES.has(name.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['customHeaders', name],
        message: `custom header '${name}' is a wire-serialization header and cannot be overridden`,
      });
    }
  }
}

/**
 * Per-model defaults keys with NO CLI parameter face (09-12 子3, design §2 #3 ②).
 * `contextWindow` is deliberately NOT here: the agent-side compaction red line
 * is computed before the CLI call, so a user-supplied window stays meaningful
 * for agy's real limits. `pricing` is metadata (never a call parameter) — allowed.
 */
const CLI_BANNED_DEFAULT_KEYS = [
  'temperature',
  'topP',
  'frequencyPenalty',
  'presencePenalty',
] as const;

/** 子3 ② — CLI keys have no HTTP parameter face: reject the transport trio + sampling/cap/extraBody model fields. */
function rejectCliParamFace(entry: ApiKeyFormShape, ctx: z.RefinementCtx): void {
  if (entry.customHeaders !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['customHeaders'],
      message: "customHeaders is not allowed on 'antigravity-cli' keys (no HTTP request face)",
    });
  }
  if (entry.timeoutSeconds !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['timeoutSeconds'],
      message:
        "timeoutSeconds is not allowed on 'antigravity-cli' keys (print-timeout is the only duration gate)",
    });
  }
  if (entry.streamingDisabled !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['streamingDisabled'],
      message: "streamingDisabled is not allowed on 'antigravity-cli' keys (no SSE face)",
    });
  }
  if (entry.clientIdentity !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['clientIdentity'],
      message:
        "clientIdentity is not allowed on 'antigravity-cli' keys (CLI keeps its own client identity contract; the HTTP User-Agent selection does not impersonate it)",
    });
  }
  if (!Array.isArray(entry.models)) return;
  for (let i = 0; i < entry.models.length; i++) {
    const model = entry.models[i];
    if (typeof model !== 'object' || model === null) continue;
    const record = model as Record<string, unknown>;
    const defaults = record.defaults;
    if (typeof defaults === 'object' && defaults !== null) {
      for (const key of CLI_BANNED_DEFAULT_KEYS) {
        if ((defaults as Record<string, unknown>)[key] !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['models', i, 'defaults', key],
            message: `'${key}' has no CLI parameter face — agy exposes no sampling/output-cap controls (defaults.contextWindow IS allowed: it feeds the agent-side compaction red line)`,
          });
        }
      }
    }
    if (record.extraBody !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['models', i, 'extraBody'],
        message: "extraBody is not allowed on 'antigravity-cli' models (no HTTP request body)",
      });
    }
  }
}

/**
 * Form mutual exclusion shared by the two persistence parse faces (strict
 * entry + renderer save), 09-12 agy provider design §2:
 *   - CLI protocols ⇒ cliExecutable optional (absent = automatic installation); baseUrl forbidden; apiKey
 *     forbidden on the strict face (the save face tolerates the renderer's ''
 *     redaction sentinel / a leftover value — the field is ignored for CLI).
 *   - HTTP forms ⇒ baseUrl + apiKey required (the pre-CLI constraint, unchanged
 *     semantics; on the save face apiKey may be '' = keep-the-existing-key);
 *     cliExecutable forbidden (CR-14: a hand-edited disk config carrying the
 *     CLI discriminator payload on an HTTP key is a form error, not silently
 *     accepted-and-dropped).
 */
function apiKeyFormRefine(saveFace: boolean) {
  return (entry: ApiKeyFormShape, ctx: z.RefinementCtx): void => {
    // 子3 ①：wire 序列化语义头禁改——不分协议（CLI 分支同样先过这道）。
    rejectBlockedCustomHeaders(entry, ctx);
    if (
      entry.localService !== undefined &&
      entry.protocol !== 'openai-compatible' &&
      entry.protocol !== 'anthropic-compatible'
    )
      ctx.addIssue({
        code: 'custom',
        path: ['localService'],
        message: `localService is only available on 'openai-compatible' or 'anthropic-compatible' connections, not '${entry.protocol}'`,
      });
    const decisionModels =
      Array.isArray(entry.models) && entry.models.some((model) => model.capability === 'decision');
    if (entry.decision !== undefined) {
      if (entry.protocol !== 'openai-compatible')
        ctx.addIssue({
          code: 'custom',
          path: ['decision'],
          message:
            'A dedicated decision connection uses the explicit decision backend on an HTTP-compatible key',
        });
      for (const field of [
        'google',
        'baseUrl',
        'cliExecutable',
        'cliConfigRef',
        'streamingDisabled',
      ] as const) {
        if (entry[field] !== undefined)
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: 'Decision transport is configured only through decision connection',
          });
      }
      const local =
        entry.decision.backend === 'semif' || entry.decision.backend === 'llama-systemone';
      if (!local && (typeof entry.apiKey !== 'string' || (!saveFace && !entry.apiKey)))
        ctx.addIssue({
          code: 'custom',
          path: ['apiKey'],
          message: 'Hosted decision API key required',
        });
      if (entry.decision.backend === 'semif' && entry.apiKey !== undefined && entry.apiKey !== '')
        ctx.addIssue({
          code: 'custom',
          path: ['apiKey'],
          message: 'SemIf CLI has no HTTP API-key field',
        });
      if (Array.isArray(entry.models))
        entry.models.forEach((model, index) => {
          if (model.capability !== 'decision')
            ctx.addIssue({
              code: 'custom',
              path: ['models', index, 'capability'],
              message: 'A dedicated decision connection contains only decision models',
            });
          if (model.extraBody !== undefined)
            ctx.addIssue({
              code: 'custom',
              path: ['models', index, 'extraBody'],
              message: 'Decision transport cannot be configured through extraBody',
            });
        });
      return;
    }
    if (decisionModels)
      ctx.addIssue({
        code: 'custom',
        path: ['decision'],
        message: 'Decision models require an explicit backend connection',
      });
    if (Array.isArray(entry.models))
      entry.models.forEach((model, index) => {
        if (
          model.imageApi !== undefined &&
          (entry.protocol !== 'openai-compatible' || model.capability !== 'image')
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['models', index, 'imageApi'],
            message: 'NovelAI format requires an HTTP image model',
          });
        }
      });
    if (isGoogleProtocol(entry.protocol)) {
      const channel =
        entry.protocol === 'google-vertex'
          ? 'vertex'
          : entry.protocol === 'google-studio'
            ? 'studio-web'
            : 'gemini-developer';
      if (entry.google?.channel !== channel)
        ctx.addIssue({
          code: 'custom',
          path: ['google'],
          message: 'Explicit matching Google channel and selected identity are required',
        });
      if (entry.cliExecutable !== undefined || entry.cliConfigRef !== undefined)
        ctx.addIssue({
          code: 'custom',
          path: ['cliConfigRef'],
          message: 'Google native transport has no CLI configuration',
        });
      if (entry.protocol === 'google-vertex') {
        if (entry.apiKey !== undefined && entry.apiKey !== '')
          ctx.addIssue({
            code: 'custom',
            path: ['apiKey'],
            message:
              'Vertex uses the selected shell credential reference, never an API-key/OAuth text field',
          });
      } else if (typeof entry.apiKey !== 'string' || (!saveFace && !entry.apiKey)) {
        ctx.addIssue({
          code: 'custom',
          path: ['apiKey'],
          message: 'Google endpoint API key is required',
        });
      }
      if (entry.protocol === 'google-studio' && !entry.baseUrl)
        ctx.addIssue({
          code: 'custom',
          path: ['baseUrl'],
          message: 'Studio native endpoint is required',
        });
      if (
        entry.customHeaders &&
        Object.keys(entry.customHeaders).some((name) =>
          /^(authorization|proxy-authorization|x-goog-api-key|x-goog-user-project|host)$/i.test(
            name,
          ),
        )
      )
        ctx.addIssue({
          code: 'custom',
          path: ['customHeaders'],
          message: 'Google selected authentication headers cannot be overridden',
        });
      return;
    }
    if (entry.google !== undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['google'],
        message: 'Google configuration requires a Google native protocol',
      });
    if (entry.protocol === 'openai-chatgpt') {
      if (entry.apiKey !== undefined && entry.apiKey !== '')
        ctx.addIssue({
          code: 'custom',
          path: ['apiKey'],
          message:
            'ChatGPT plan authentication belongs to Main native registration, never an API-key field',
        });
      for (const field of [
        'baseUrl',
        'cliExecutable',
        'cliConfigRef',
        'customHeaders',
        'clientIdentity',
        'timeoutSeconds',
        'streamingDisabled',
        'verifySsl',
      ] as const) {
        if (entry[field] !== undefined)
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `ChatGPT plan configuration has no '${field}' transport field; Main native registration is required`,
          });
      }
      return;
    }
    if (isCliProtocol(entry.protocol)) {
      if (entry.baseUrl !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['baseUrl'],
          message: `baseUrl is not allowed on '${entry.protocol}' keys`,
        });
      }
      if (!saveFace && entry.apiKey !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['apiKey'],
          message: `apiKey is not allowed on '${entry.protocol}' keys`,
        });
      }
      // 子3 ②：CLI 键无 HTTP 参数面——传输三件 + 采样族/输出上限/extraBody 拒。
      rejectCliParamFace(entry, ctx);
      return;
    }
    // CR-14（09-12 agy provider CR 批）：反向互斥——HTTP 键带 cliExecutable 即报错
    //（镜像 CLI 面的 baseUrl 禁填；renderer 草稿面 HTTP 形态本就不构造该字段，此门
    // 针对盘上手编坏配置）。
    if (entry.cliExecutable !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cliExecutable'],
        message: `cliExecutable is not allowed on '${entry.protocol}' keys`,
      });
    }
    if (entry.cliConfigRef !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cliConfigRef'],
        message: `cliConfigRef is not allowed on '${entry.protocol}' keys`,
      });
    }
    if (entry.baseUrl === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['baseUrl'],
        message: `baseUrl is required for '${entry.protocol}' keys`,
      });
    }
    if (saveFace) {
      if (entry.apiKey === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['apiKey'],
          message: `apiKey is required for '${entry.protocol}' keys ('' keeps the existing key)`,
        });
      }
      return;
    }
    if (typeof entry.apiKey !== 'string' || entry.apiKey.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiKey'],
        message: `apiKey is required for '${entry.protocol}' keys`,
      });
    }
  };
}

export const apiKeyEntrySchema = apiKeyEntryObjectSchema.superRefine(apiKeyFormRefine(false));

/** Explicit author choice. Absence retains the remote embedding path. */
export const embeddingBackendSchema = z.enum(['remote', 'local']);

export const modelConfigSchema = z.object({
  keys: z.array(apiKeyEntrySchema),
  enhancedGeneration: enhancedGenerationConfigSchema.optional(),
  decisionRouting: decisionRoutingConfigSchema.optional(),
  /**
   * Optional user-named embedding model used for KB indexing (VS1). When set,
   * the indexer uses this exact `{keyId, modelId}` regardless of pattern
   * auto-detection. Absent (`undefined`) → resolveEmbeddingModel falls back to
   * the first enabled model whose capability === 'embedding' (pattern detect).
   * Persisted in a sidecar file (see configIpc); `.optional()` means existing
   * configs without the field parse unchanged (no data migration).
   */
  embeddingBackend: embeddingBackendSchema.optional(),
  embeddingModel: modelRefSchema.optional(),
  /**
   * Optional user-named rerank model used for the KB retrieval rerank stage
   * (Story 2.1). When set, the retrieval core uses this exact `{keyId, modelId}`
   * for cross-encoder reranking regardless of capability auto-detection. Absent
   * (`undefined`) -> resolveRerankModel falls back to the first enabled model
   * whose capability === 'rerank' (auto-detect). Persisted in a sidecar file
   * (mirror of embeddingModel); `.optional()` means existing configs without the
   * field parse unchanged (no data migration).
   */
  rerankModel: modelRefSchema.optional(),
  rerankBackend: z.enum(['remote', 'local']).optional(),
  /**
   * Optional user-named vision model used for image analysis (Story 3.6 R9b).
   * When set, `runVisionAnalysis` sends multimodal parts messages to this exact
   * `{keyId, modelId}`. Absent (`undefined`) -> the vision path degrades to the
   * MANUAL export protocol (image saved + copied to clipboard + suggested
   * prompt) — the main text model is NEVER blind-tried with images (a middleman
   * that silently strips them would turn analysis into hallucination).
   * Persisted in a sidecar file (mirror of embeddingModel/rerankModel);
   * `.optional()` means existing configs without the field parse unchanged
   * (no data migration).
   */
  visionModel: modelRefSchema.optional(),
  /**
   * Task-oriented model routing (C3.2 + thinking policy): per-slot assignments
   * (model ref + optional thinking policy, see slotAssignmentSchema) for the
   * writing pipeline stages (see taskModelSlotSchema). A slot absent from the
   * record → resolveTaskModel yields undefined → the provider default
   * sentinel → shell resolveModel auto-picks (the pre-routing behavior).
   * Persisted in a sidecar file (mirror of embeddingModel/rerankModel/
   * visionModel); `.optional()` means existing configs without the field parse
   * unchanged (no data migration), and ref-only slot values keep parsing
   * unchanged too (the policy fields are optional).
   */
  taskModels: taskModelRecordSchema.optional(),
  /**
   * Model pools (9.8 创作模式 W1, design §1.2): user-named pools of model refs
   * for DIVERSITY-oriented dispatch (council / multi-model discussion). Members
   * are references to existing key configs — never redefinitions. Consumed by
   * the agent dispatch seam's `pool:<name>` override via the injected pool
   * resolver; edited on the settings page next to the slot table. This is an
   * orchestration-parameter config face, NOT a second user model-control plane
   * (2026-08-21 decision 6dc39ac3 extinguished the workbench per-session
   * selector; per-call refs keep flowing on the wire). Persisted in the same
   * task-models sidecar (`pools.<name>.N.*` flat keys); `.optional()` means
   * existing configs parse unchanged (no migration). Presets deliberately do
   * NOT snapshot pools (slot snapshots only — mirror of the embed/rerank/vision
   * exclusion; applying a preset preserves the on-disk pools).
   */
  pools: taskModelPoolRecordSchema.optional(),
  /**
   * Name of the task-model preset currently applied to the sidecar (C3.2 W2
   * 多套预设). Written by the `taskPresets:apply` path ONLY — the save face
   * (modelConfigSaveSchema) deliberately omits this field, so any manual
   * slot-designation save strips the key on disk = the「自定义」marker (explicit
   * marker, no content comparison — a hand-edited preset file would make a
   * comparison lie). Load-face `.optional()` means existing configs parse
   * unchanged; the sidecar reader ignores keys outside the slot enum, so the
   * marker is invisible to the pre-existing disk reader (rollback-safe).
   */
  activePreset: z.string().min(1).optional(),
});

/**
 * Save-side variant: the renderer redacts apiKey to '' to mean "keep the
 * existing encrypted key" (see writeModelConfig). Validation must allow the
 * empty sentinel here, while modelConfigSchema keeps enforcing min(1) elsewhere.
 */
export const modelConfigSaveSchema = z
  .object({
    // 09-12 agy provider: extends the refinement-free entry object (NOT the
    // strict apiKeyEntrySchema — that is a ZodEffects and has no .extend), then
    // applies the same form refine in its save-face variant (apiKey '' sentinel
    // allowed; CLI keys tolerate the renderer's redacted apiKey).
    keys: z.array(
      apiKeyEntryObjectSchema
        .extend({ apiKey: z.string().optional() })
        .superRefine(apiKeyFormRefine(true)),
    ),
    enhancedGeneration: enhancedGenerationConfigSchema.optional(),
    decisionRouting: decisionRoutingConfigSchema.optional(),
    embeddingBackend: embeddingBackendSchema.optional(),
    embeddingModel: modelRefSchema.optional(),
    /**
     * Optional user-named rerank model used for the KB retrieval rerank stage
     * (Story 2.1). When set, the retrieval core uses this exact `{keyId, modelId}`
     * for cross-encoder reranking regardless of capability auto-detection. Absent
     * (`undefined`) -> resolveRerankModel falls back to the first enabled model
     * whose capability === 'rerank' (auto-detect). Persisted in a sidecar file
     * (mirror of embeddingModel); `.optional()` means existing configs without the
     * field parse unchanged (no data migration).
     */
    rerankModel: modelRefSchema.optional(),
    rerankBackend: z.enum(['remote', 'local']).optional(),
    /** Vision model (Story 3.6 R9b) — mirror of modelConfigSchema.visionModel. */
    visionModel: modelRefSchema.optional(),
    /** Task model routing slots (C3.2 + thinking policy) — mirror of modelConfigSchema.taskModels. */
    taskModels: taskModelRecordSchema.optional(),
    /** Model pools (9.8 创作模式 W1) — mirror of modelConfigSchema.pools. */
    pools: taskModelPoolRecordSchema.optional(),
  })
  .superRefine((config, ctx) => {
    if (config.enhancedGeneration) {
      for (const issue of enhancedGenerationConfigIssues(config.enhancedGeneration, config.keys)) {
        ctx.addIssue({ code: 'custom', path: ['enhancedGeneration'], message: issue });
      }
    }
    if (config.decisionRouting) {
      for (const issue of decisionRoutingConfigIssues(config.decisionRouting, config.keys)) {
        ctx.addIssue({ code: 'custom', path: ['decisionRouting'], message: issue });
      }
    }
  });

export type ModelCapability = z.infer<typeof modelCapabilitySchema>;
export type ModelProtocol = z.infer<typeof modelProtocolSchema>;
export type ThinkingKind = z.infer<typeof thinkingKindSchema>;
export type ModelLimits = z.infer<typeof modelLimitsSchema>;
export type DiscoveredModel = z.infer<typeof discoveredModelSchema>;
export type ApiKeyConfig = z.infer<typeof apiKeyConfigSchema>;
export type ApiKeyEntry = z.infer<typeof apiKeyEntrySchema>;
export type ModelConfig = z.infer<typeof modelConfigSchema>;
export type SlotAssignment = z.infer<typeof slotAssignmentSchema>;
export type SlotFallbackEntry = z.infer<typeof slotFallbackEntrySchema>;
export type TaskModelPoolEntry = z.infer<typeof taskModelPoolEntrySchema>;
export type TaskModelPoolRecord = z.infer<typeof taskModelPoolRecordSchema>;

/* ── C3.2 W2 多套预设：taskPresets:* 通道族契约（一预设一档 sidecar）──
 *
 * 预设 = 全部任务档（taskModelSlotSchema 动态迭代，现行 10 档）指派的全量快照
 *（modelRef + thinking/thinkingCustom + fallbacks），一预设一档存
 * `~/.orison/model/task-model-presets/<name>.yaml`（mirror keys/ 一键一档先例）。
 * 刻意不含 embed/rerank/vision 指派——embedding 换模型触发全量重嵌，预设切换
 * 不得静默引发（prd D2 边界）。载荷形状与 task-models.yaml 同构（flat
 * slot.* 键），读侧复用同一容错 reader（旁路 mtime 缓存防串档）。
 */

/**
 * Preset name — file-name-safe subset only (`[A-Za-z0-9_-]`, 1–64 chars): the
 * name IS the file name (`<name>.yaml`), so path-traversal characters are
 * structurally impossible. Loud zod rejection (模式 A caller-side).
 */
export const taskPresetNameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** One entry of the `taskPresets:list` payload. */
export const taskPresetSummarySchema = z.object({
  name: z.string().min(1),
  slotCount: z.number().int().nonnegative(),
  hasFallbacks: z.boolean(),
  /** local = stored mark AND still all-local under current keys (ABSENT=false); localInvalid = stale mark. */ local:
    z.boolean().optional(),
  localInvalid: z.boolean().optional(),
});
export type TaskPresetSummary = z.infer<typeof taskPresetSummarySchema>;

/**
 * 模式 A typed result for save/apply/delete (预期内用户失败不 throw——见
 * spec shell/ipc-handlers 错误返回契约)。Stable machine-readable codes:
 * `invalid-name`（zod name 校验失败）/ `not-found`（预设档不存在或无有效档）/
 * `no-slots`（save 时当前无任何任务档指派可快照）/ `operation-failed`
 * （磁盘读写异常）。
 */
export type TaskPresetErrorCode =
  | 'invalid-name'
  | 'not-found'
  | 'no-slots'
  | 'operation-failed'
  | 'local-invalid';
export type TaskPresetMutationResult =
  | { ok: true }
  | {
      ok: false;
      error: TaskPresetErrorCode;
      violations?: import('./local-model').TaskPresetLocalViolation[];
    };
export type ModelDefaults = z.infer<typeof modelDefaultsSchema>;
export type ModelPricing = z.infer<typeof pricingSchema>;

/**
 * Resolved model info passed within the desktop main process for generation.
 * Never serialised to the renderer or sent over the network.
 */
export type ResolvedModel = {
  keyId: string;
  modelId: string;
  protocol: ModelProtocol;
  /** Frozen nonsecret Google selection. Authentication is resolved only in main. */
  google?: GoogleConnection;
  /**
   * HTTP forms: the endpoint base URL. CLI forms (`antigravity-cli`): '' —
   * the CLI driver never reads it; the form guarantees it is absent on the
   * key (resolveModel fills '' to keep this field non-optional).
   */
  baseUrl: string;
  /** HTTP forms: decrypted key. CLI forms: '' (see baseUrl). */
  apiKey: string;
  capability: ModelCapability;
  /**
   * Registry-derived thinking capability kind (thinking adapters task).
   * Optional: unknown models resolve without it → thinking controls are not
   * injected (auto semantics) and caps fall back to the protocol guardrail.
   */
  thinkingKind?: ThinkingKind;
  /**
   * Registry-derived official limits (thinking adapters task). Optional — see
   * modelLimitsSchema. 09-12 子3: per-field PARTIAL — resolveModel's synthesis
   * (resolveModelInfoWithDefaults) lets a user override fill only the named
   * field; a missing sibling means "unknown" (consumers read per-field with
   * optional chaining; unknown maxOutputTokens → protocol guardrail fallback).
   */
  limits?: Partial<ModelLimits>;
  /**
   * Central model metadata, overridden by an explicit saved defaults.vision author declaration.
   * True permits image input only on a separately qualified carrier; false selects the configured
   * vision relay. ABSENT remains unknown and refuses images unless this exact native task is
   * the already-authorized frozen vision-role target. It never implies a tested entitlement.
   */
  vision?: boolean;
  /**
   * CLI-form executable path (09-12 agy provider, design §2). Present iff the
   * key's protocol is 'antigravity-cli' (resolveModel conditional-spreads it,
   * mirroring vision/limits) — ABSENT for HTTP keys. The protocol-layer CLI
   * dispatch treats a CLI-protocol model without this field as a config error.
   */
  cliExecutable?: string;
  cliConfigRef?: string;
  /** Author-configured output control; never a catalog/model statistical bound. */
  configuredMaxOutputTokens?: number;
  /**
   * ── HTTP provider params face (09-12 子3, design §2 #4) ──
   * Minimal explicit projections of the key/model params the protocol + gateway
   * layers actually consume (NOT a wholesale defaults passthrough). All
   * optional + resolveModel conditional-spreads them (ABSENT semantics,
   * mirroring limits/vision/cliExecutable). `defaults.contextWindow`/
   * `maxOutputTokens` do NOT ride here — they synthesize into `limits` via
   * resolveModelInfoWithDefaults; `pricing` has zero protocol consumption.
   */
  /** Per-key custom headers — protocol layer merges them into every request (same-name overrides built-ins). */
  customHeaders?: Record<string, string>;
  /**
   * D3 客户端标识：由 shell 唯一 resolveModel 按 key.clientIdentity 解析出的出站
   * User-Agent 字符串（完整成品串，协议层原样注入标识槽；版本来源是实际构建
   * app.getVersion() 与固定 pi-ai 依赖版本，不在协议层拼装）。ABSENT = 旧配置/显式
   * customHeaders 覆盖形态——协议层不得注入任何 User-Agent。CLI 形态键永不携带。
   */
  clientUserAgent?: string;
  /** Per-model extraBody — deep-merged at both protocol body-assembly tails (user-explicit wins). */
  extraBody?: Record<string, unknown>;
  /** Per-model sampling default — fills the slot when the request carries no explicit value (缺省补位, not override). */
  defaultTemperature?: number;
  defaultTopP?: number;
  defaultFrequencyPenalty?: number;
  defaultPresencePenalty?: number;
  /** Per-key first-event window override (seconds). Value-source replacement of the lane default; disposition unchanged. */
  timeoutSeconds?: number;
  /** Skip TLS verification for this key (per-key undici dispatcher; ABSENT = verify ON). */
  verifySsl?: boolean;
  /** SSE fuse — shell gateway short-circuits streaming to the non-streaming path when true. */
  streamingDisabled?: boolean;
};

// ── Model registry types ──

export type ModelRegistryEntry = {
  pattern: string;
  capability: ModelCapability;
  alias: string;
  /** Thinking capability kind for this family — absent = no verified thinking data. */
  thinking?: ThinkingKind;
  /** Official limits for this family — absent = unknown (guardrail fallback). */
  limits?: ModelLimits;
  /** 图片输入能力 — `true` 仅限确定性多模态家族；ABSENT = 未验证（≠不支持），走 visionModel 转述安全路径。 */
  vision?: boolean;
};

export type ModelRegistry = {
  entries: ModelRegistryEntry[];
};
