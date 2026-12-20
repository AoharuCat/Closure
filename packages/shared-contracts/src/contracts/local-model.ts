import { z } from 'zod';
import { modelRefSchema } from './model-ref';
import type { ApiKeyConfig, ModelConfig, ModelProtocol } from './model';

type LocalModelRef = z.infer<typeof modelRefSchema>;

/**
 * Pure local-model predicate shared by main, renderer and agent-facing
 * contracts. A connection only counts as local when its protocol is
 * HTTP-compatible AND either its explicit non-sensitive `localService` label
 * is true or its effective endpoint is loopback. Google-native, ChatGPT-plan
 * and CLI protocols are never local (even if a hand-edited file carries the
 * label; form refinements reject that combination on write/read faces).
 */
export const LOCAL_MODEL_PROTOCOLS: ReadonlySet<ModelProtocol> = new Set<ModelProtocol>([
  'openai-compatible',
  'anthropic-compatible',
]);

function isValidIpv4Tail(a: string, b: string, c: string): boolean {
  return Number(a) <= 255 && Number(b) <= 255 && Number(c) <= 255;
}

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '::1') return true;
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+localhost$/.test(hostname)) return true;
  const ipv4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4) return isValidIpv4Tail(ipv4[1]!, ipv4[2]!, ipv4[3]!);
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(hostname)) return true;
  const mapped = /^::ffff:127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (mapped) return isValidIpv4Tail(mapped[1]!, mapped[2]!, mapped[3]!);
  return false;
}

/**
 * Stricter single-source loopback check. WHATWG URL hostnames keep IPv6
 * brackets, so `[::1]` and `::1` both normalize to the same host.
 */
export function isLoopbackEndpoint(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return false;
  if (/[\0\r\n\s]/.test(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return isLoopbackHostname(hostname);
}

export type LocalProviderKeyLike = Pick<
  ApiKeyConfig,
  'protocol' | 'baseUrl' | 'localService' | 'decision'
>;

/**
 * Connection-level locality: eligible protocol AND (explicit local-service
 * declaration OR loopback effective endpoint). Dedicated decision connections
 * use `decision.endpoint`; `semif` has no endpoint and therefore requires the
 * explicit label; `llama-systemone` is already forced onto loopback by its
 * own schema (`decision.ts`).
 */
export function isLocalProviderKey(key: LocalProviderKeyLike): boolean {
  if (!LOCAL_MODEL_PROTOCOLS.has(key.protocol)) return false;
  if (key.localService === true) return true;
  if (key.decision !== undefined) {
    if (key.decision.backend === 'semif') return false;
    return isLoopbackEndpoint(key.decision.endpoint);
  }
  return isLoopbackEndpoint(key.baseUrl);
}

/**
 * Whether `ref` points at an existing connection that satisfies the local
 * definition. Model existence/enabled state is checked separately by
 * `validateLocalRef`. Auto-pick sentinels (`default`/blank key) can never be
 * proven local.
 */
export function isLocalModelRef(
  config: Pick<ModelConfig, 'keys'>,
  ref: LocalModelRef | null | undefined,
): boolean {
  if (!ref || typeof ref.keyId !== 'string' || ref.keyId.length === 0) return false;
  if (ref.keyId === 'default') return false;
  const key = config.keys.find((candidate) => candidate.id === ref.keyId);
  return key !== undefined && isLocalProviderKey(key);
}

export const TASK_PRESET_LOCAL_VIOLATION_REASONS = [
  'unknown-key',
  'model-not-found',
  'model-disabled',
  'protocol-not-local',
  'endpoint-not-loopback',
] as const;

export const taskPresetLocalViolationSchema = z.object({
  path: z.string(),
  keyId: z.string(),
  modelId: z.string(),
  reason: z.enum(TASK_PRESET_LOCAL_VIOLATION_REASONS),
});
export type TaskPresetLocalViolation = z.infer<typeof taskPresetLocalViolationSchema>;
export type TaskPresetLocalViolationReason = TaskPresetLocalViolation['reason'];

/**
 * Validate one model ref against the local definition + model availability.
 * Returns the first violation or `undefined` when the ref resolves to an
 * enabled model on a local connection. `path` is echoed verbatim (e.g.
 * `taskModels.writer-draft.fallbacks[1]`) for user-facing diagnostics.
 */
export function validateLocalRef(
  config: Pick<ModelConfig, 'keys'>,
  ref: LocalModelRef | null | undefined,
  path = '',
): TaskPresetLocalViolation | undefined {
  const keyId = typeof ref?.keyId === 'string' ? ref.keyId : '';
  const modelId = typeof ref?.modelId === 'string' ? ref.modelId : '';
  if (keyId.length === 0 || keyId === 'default') {
    return { path, keyId, modelId, reason: 'unknown-key' };
  }
  const key = config.keys.find((candidate) => candidate.id === keyId);
  if (!key) return { path, keyId, modelId, reason: 'unknown-key' };
  if (!LOCAL_MODEL_PROTOCOLS.has(key.protocol) || key.decision !== undefined) {
    return { path, keyId, modelId, reason: 'protocol-not-local' };
  }
  if (!isLocalProviderKey(key)) {
    return { path, keyId, modelId, reason: 'endpoint-not-loopback' };
  }
  if (modelId.length === 0) return { path, keyId, modelId, reason: 'model-not-found' };
  const model = key.models.find((candidate) => candidate.id === modelId);
  if (!model) return { path, keyId, modelId, reason: 'model-not-found' };
  if (model.capability === 'decision') {
    return { path, keyId, modelId, reason: 'protocol-not-local' };
  }
  if (model.enabled === false) return { path, keyId, modelId, reason: 'model-disabled' };
  return undefined;
}

/**
 * Validate every configured task slot and its full fallback chain. Verification
 * order follows entries of `slots`; paths are rooted at `taskModels.<slot>`
 * with `fallbacks[i]` suffixes.
 */
export function validateTaskSlotsLocal(
  config: Pick<ModelConfig, 'keys'>,
  slots: ModelConfig['taskModels'] | null | undefined,
): TaskPresetLocalViolation[] {
  const violations: TaskPresetLocalViolation[] = [];
  if (!slots) return violations;
  for (const [slot, assignment] of Object.entries(slots)) {
    if (!assignment) continue;
    const primary = validateLocalRef(
      config,
      { keyId: assignment.keyId, modelId: assignment.modelId },
      `taskModels.${slot}`,
    );
    if (primary) violations.push(primary);
    const fallbacks = assignment.fallbacks ?? [];
    for (let index = 0; index < fallbacks.length; index += 1) {
      const entry = fallbacks[index];
      if (!entry) continue;
      const violation = validateLocalRef(
        config,
        { keyId: entry.keyId, modelId: entry.modelId },
        `taskModels.${slot}.fallbacks[${index}]`,
      );
      if (violation) violations.push(violation);
    }
  }
  return violations;
}

/**
 * True when at least one enabled text model on a local, non-decision
 * connection exists — the candidate pool for auto-pick under local-only mode.
 */
export function hasEnabledLocalTextModel(config: Pick<ModelConfig, 'keys'>): boolean {
  for (const key of config.keys) {
    if (key.decision !== undefined) continue;
    if (!isLocalProviderKey(key)) continue;
    for (const model of key.models) {
      if (model.enabled !== false && model.capability === 'text') return true;
    }
  }
  return false;
}
