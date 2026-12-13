import type {
  ModelProtocol,
  ResolvedModel,
  ThinkingControl,
  ThinkingKind,
} from '@closure/shared-contracts';
import {
  THINKING_PROFILES,
  mapLevel,
  resolveGoogleThinkingConfig,
  validateCustom,
} from '@closure/shared-contracts';
import type { ProtocolCallContext } from './types';

const FIRST_EVENT_TIMEOUT_MS = 60_000;
const BACKGROUND_FIRST_EVENT_TIMEOUT_MS = 240_000;
const CLAUDE_BUDGET_MIN_TOKENS = 1_024;
const CLAUDE_BUDGET_MAX_TOKENS_HEADROOM = 8_192;

function firstEventWindowMs(ctx: ProtocolCallContext | undefined): number {
  return ctx?.lane === 'background' ? BACKGROUND_FIRST_EVENT_TIMEOUT_MS : FIRST_EVENT_TIMEOUT_MS;
}

export function streamWindowMs(model: ResolvedModel, ctx: ProtocolCallContext | undefined): number {
  return model.timeoutSeconds !== undefined ? model.timeoutSeconds * 1000 : firstEventWindowMs(ctx);
}

/** Effective thinking state after resolving a ThinkingControl against a kind. */
type EffectiveThinking = {
  /** Vendor effort value; claude-budget carries budget_tokens here as a numeric string. */
  effort?: string;
  /** Effective on/off state (forced models degrade illegal off to the weakest legal on state). */
  on: boolean;
  /** Whether any thinking parameter will be injected at all. */
  injected: boolean;
  /** Runtime guard: 'off' arrived on a forced model → degraded to the weakest legal on state. */
  offDegraded?: boolean;
  /** Runtime guard: a custom value failed re-validation → injection skipped. */
  invalidCustom?: string;
};

/**
 * Resolve a control into the effective vendor state. PURE — warnings for the
 * degraded/invalid cases are emitted by `applyThinkingControls` so repeated
 * reads (e.g. the zen probe arming check) never double-log. `limits` feeds the
 * limits-aware custom re-validation (CR-020).
 */
export function resolveThinking(
  control: ThinkingControl,
  kind: ThinkingKind,
  limits?: ResolvedModel['limits'],
): EffectiveThinking {
  if (control.level === 'auto') return { on: false, injected: false };
  if (control.level === 'custom') {
    // Defense in depth: the schema + UI gate custom values, but this layer can
    // be reached with hand-built requests — re-validate, skip on failure.
    if (!control.custom) return { on: false, injected: false, invalidCustom: '' };
    const checked = validateCustom(kind, control.custom, limits);
    if (!checked.ok) return { on: false, injected: false, invalidCustom: control.custom };
    return { effort: checked.value, on: true, injected: true };
  }
  const mapped = mapLevel(kind, control.level);
  if (mapped.effort === undefined && mapped.on === undefined) {
    return { on: false, injected: false }; // gemini (v1 not injectable) and friends
  }
  if (mapped.on === false && !THINKING_PROFILES[kind].offLegal) {
    // Forced-thinking model + illegal off (the UI normally greys this out):
    // degrade to the weakest legal on state — GLM-5.3's own migration guidance
    // is enabled + reasoning_effort=low; Claude forced kinds degrade to
    // adaptive+low (design §2.1).
    const fallback = mapLevel(kind, 'low');
    return { effort: fallback.effort, on: true, injected: true, offDegraded: true };
  }
  return { effort: mapped.effort, on: mapped.on !== false, injected: true };
}

const kindProtocolSkipWarned = new Set<string>();

function warnKindProtocolSkipOnce(
  protocol: ModelProtocol,
  kind: ThinkingKind,
  skipWarnKey: string | undefined,
): void {
  const key = skipWarnKey ?? `${protocol}:${kind}`;
  if (kindProtocolSkipWarned.has(key)) return;
  kindProtocolSkipWarned.add(key);
  console.warn(
    `[model-protocols] thinking policy for a ${kind} model is not injectable on the ${protocol} path (kind × protocol mismatch); skipping injection — the selected thinking level will not reach the model`,
  );
}

/**
 * Translate thinking controls onto a request body (design §2.1 dispatch
 * table). Returns whether anything was injected — callers use it to tell
 * "asked on, got nothing back" apart for the zen probe. `auto`, absent
 * controls, unknown kinds, and gemini leave the body byte-identical
 * (zero-regression discipline). `context` is optional call-site metadata:
 * `skipWarnKey` dedupes the CR-006 kind×protocol warning per (keyId, kind),
 * and `limits` feeds the limits-aware custom re-validation (CR-020).
 */
export function applyThinkingControls(
  body: Record<string, unknown>,
  control: ThinkingControl | undefined,
  kind: ThinkingKind | undefined,
  protocol: ModelProtocol,
  context?: {
    /** Warn-once key for the CR-006 kind × protocol mismatch — `${keyId}:${kind}` from the live call sites. */
    skipWarnKey?: string;
    /** Model's official limits, for the limits-aware custom validation (CR-020). */
    limits?: ResolvedModel['limits'];
    /** Caller-admitted output ceiling (`max_tokens` hard cap); clamps claude-budget safely below cap. */
    maxTokensCeiling?: number;
  },
): boolean {
  if (!control || !kind) return false;
  const effective = resolveThinking(control, kind, context?.limits);
  if (!effective.injected) {
    if (effective.invalidCustom !== undefined) {
      console.warn(
        `[model-protocols] thinking custom value '${effective.invalidCustom}' is not valid for ${kind}; skipping thinking injection`,
      );
    }
    return false;
  }
  if (effective.offDegraded) {
    console.warn(
      `[model-protocols] thinking 'off' is illegal on ${kind} (forced-thinking model); degrading to the weakest legal on state`,
    );
  }

  if (protocol === 'anthropic-compatible') {
    switch (kind) {
      case 'claude-forced':
      case 'claude-5':
      case 'claude-4x': {
        // Adaptive generations; display 'summarized' because the 'omitted'
        // default returns empty-text blocks and the user explicitly asked for
        // thinking (expectation management, design §2.1).
        body.thinking = effective.on
          ? { type: 'adaptive', display: 'summarized' }
          : { type: 'disabled' };
        if (effective.on && effective.effort !== undefined) {
          body.output_config = { effort: effective.effort };
        }
        break;
      }
      case 'claude-budget': {
        if (effective.on && effective.effort !== undefined) {
          const requestedBudget = Number(effective.effort);
          const floor = requestedBudget + CLAUDE_BUDGET_MAX_TOKENS_HEADROOM;
          const current = typeof body.max_tokens === 'number' ? body.max_tokens : 0;
          const ceiling = context?.maxTokensCeiling ?? context?.limits?.maxOutputTokens;
          if (ceiling !== undefined) {
            if (ceiling <= CLAUDE_BUDGET_MIN_TOKENS) {
              return false;
            }
            const targetMaxTokens = Math.min(ceiling, Math.max(current, floor));
            const headroom = Math.min(
              CLAUDE_BUDGET_MAX_TOKENS_HEADROOM,
              Math.floor(targetMaxTokens / 4),
            );
            const budget =
              requestedBudget < targetMaxTokens
                ? requestedBudget
                : Math.max(
                    CLAUDE_BUDGET_MIN_TOKENS,
                    Math.min(targetMaxTokens - 1, targetMaxTokens - headroom),
                  );
            body.thinking = { type: 'enabled', budget_tokens: budget };
            body.max_tokens = targetMaxTokens;
          } else {
            body.thinking = { type: 'enabled', budget_tokens: requestedBudget };
            // Legacy rule: budget_tokens must stay BELOW max_tokens — lift the
            // total so the request stays legal even when the caller's cap sits
            // under budget + answer room (design §2.1).
            body.max_tokens = Math.max(current, floor);
          }
        } else {
          body.thinking = { type: 'disabled' };
        }
        break;
      }
      case 'deepseek-v4': {
        // DeepSeek's Anthropic-format endpoint speaks DIFFERENT field names
        // than Claude's own (research A §4): the switch lives at
        // `reasoning.effort` ('none' = off), strength rides `output_config`.
        body.reasoning = { effort: effective.on ? (effective.effort ?? 'high') : 'none' };
        if (effective.on && effective.effort !== undefined) {
          body.output_config = { effort: effective.effort };
        }
        break;
      }
      default:
        // OpenAI-path kinds routed at an Anthropic-format endpoint (gemini
        // never reaches here — it early-returns as non-injectable): no
        // verified wire shape — leave the body alone, warn once (CR-006).
        warnKindProtocolSkipOnce(protocol, kind, context?.skipWarnKey);
        return false;
    }
  } else {
    switch (kind) {
      case 'glm-forced-effort':
      case 'glm-forced-basic':
      case 'glm-dynamic-effort':
      case 'glm-dynamic-basic':
      case 'kimi-k2':
      case 'kimi-k27-forced': // CR-009: same ecosystem switch — 'enabled' only ever lands here (offLegal=false)
      case 'deepseek-v4':
        // GLM / Kimi / DeepSeek ecosystem switch: top-level `thinking.type`
        // (sub-keys differ per vendor for preserved-thinking features, which
        // follow compaction semantics — v1 sends the switch only).
        body.thinking = { type: effective.on ? 'enabled' : 'disabled' };
        break;
      case 'kimi-k3':
        // K3's official guidance is to NOT send thinking at all (always on;
        // disabled errors) — only reasoning_effort applies (research A §2).
        break;
      case 'openai-o':
      case 'gpt5':
        // OpenAI first-party endpoints have no thinking switch parameter.
        break;
      default:
        // Claude kinds routed at an OpenAI-compatible relay (e.g. a claude-*
        // model behind a middleman gateway): nothing verified to inject —
        // leave the body alone, warn once (CR-006).
        warnKindProtocolSkipOnce(protocol, kind, context?.skipWarnKey);
        return false;
    }
    if (effective.effort !== undefined) body.reasoning_effort = effective.effort;
    else delete body.reasoning_effort; // this function owns the key — an off state must not carry a stale effort
  }

  const profile = THINKING_PROFILES[kind];
  if (profile.dropTemperature && effective.on) delete body.temperature;
  return true;
}

/**
 * Apply forward-compatible Gemini / Google native `generationConfig.thinkingConfig`
 * using the single-source resolver in `@closure/shared-contracts`.
 */
export function applyGoogleThinkingControls(
  generationConfig: Record<string, unknown>,
  control: ThinkingControl | undefined,
  model: ResolvedModel,
  maxTokens: number | undefined,
): boolean {
  const resolved = resolveGoogleThinkingConfig(control, model.modelId, {
    thinkingKind: model.thinkingKind,
    maxTokens: maxTokens ?? model.limits?.maxOutputTokens,
  });
  if (!resolved) return false;
  generationConfig.thinkingConfig = resolved;
  return true;
}
