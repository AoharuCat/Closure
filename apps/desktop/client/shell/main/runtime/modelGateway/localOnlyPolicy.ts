import {
  isLocalProviderKey,
  validateLocalRef,
  type ApiKeyEntry,
  type GenerateFallbackEntry,
  type ModelCapability,
  type ModelConfig,
  type ModelRef,
  type ResolvedModel,
  type TaskPresetLocalViolation,
  type TaskPresetLocalViolationReason,
} from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { isProjectLocalOnly } from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import { ModelResolutionError, resolveModel } from './modelResolution';

export { isProjectLocalOnly, ModelResolutionError };

export type LocalOnlyModelBlockedReason = TaskPresetLocalViolationReason | 'no-local-model';

const SETTINGS_HINT =
  '请前往「设置 → 模型 → 任务模型」选择本地服务连接（本地服务标记或回环端点），或在项目中关闭「仅本地模型」开关。';

/** Pre-dispatch refusal for a project with local-only mode enabled. Carries no credentials or endpoints. */
export class LocalOnlyModelBlockedError extends Error {
  readonly code = 'local-only-model-blocked' as const;
  readonly violations: TaskPresetLocalViolation[];
  readonly slot: string;
  readonly reason: LocalOnlyModelBlockedReason;

  constructor(
    violations: TaskPresetLocalViolation[],
    opts: { slot?: string; noLocalModel?: boolean } = {},
  ) {
    const primary = violations[0];
    const slot = opts.slot ?? primary?.path ?? 'model';
    const reason: LocalOnlyModelBlockedReason =
      opts.noLocalModel || !primary ? 'no-local-model' : primary.reason;
    const target = primary ? `${primary.keyId || 'auto'}/${primary.modelId || 'auto'}` : 'auto';
    super(`[local-only-model-blocked] ${slot}: ${target} (${reason}). ${SETTINGS_HINT}`);
    this.name = 'LocalOnlyModelBlockedError';
    this.violations = violations;
    this.slot = slot;
    this.reason = reason;
  }
}

const isSentinelId = (id: string | undefined): boolean => !id || id === 'default';

const isSentinelRef = (ref: ModelRef): boolean =>
  isSentinelId(ref.keyId) || isSentinelId(ref.modelId);

function localScopeKeys(config: ModelConfig) {
  return config.keys.filter((key) => !key.decision && isLocalProviderKey(key));
}

/** Auto-pick capability: non-text slots name their own capability; every other slot picks text. */
function autoPickCapability(slot: string, explicit: ModelCapability | undefined): ModelCapability {
  if (explicit) return explicit;
  return slot === 'image' || slot === 'embedding' || slot === 'rerank' ? slot : 'text';
}

/** Restrict auto-pick and fallback candidate lists to local, non-decision connections. */
export function scopeConfigForLocalOnly(
  projectPath: string | undefined,
  config: ModelConfig,
): ModelConfig {
  if (!isProjectLocalOnly(projectPath)) return config;
  return { ...config, keys: localScopeKeys(config) };
}

function blockedViolation(
  config: ModelConfig,
  ref: ModelRef,
  slot: string,
): TaskPresetLocalViolation | undefined {
  return validateLocalRef(config, ref, slot);
}

/**
 * Rewrite a sentinel ref (`default`/blank key or model) to a concrete local `{ keyId, modelId }`
 * so no downstream unscoped `resolveModel(default)` can land on a cloud connection.
 */
function concreteLocalTarget(
  config: ModelConfig,
  ref: ModelRef,
  slot: string,
  capability: ModelCapability,
): ModelRef {
  const localKeys = localScopeKeys(config);
  const picks = (model: ApiKeyEntry['models'][number]) =>
    model.enabled !== false && model.capability === capability;
  if (!isSentinelId(ref.keyId)) {
    const key = localKeys.find((candidate) => candidate.id === ref.keyId);
    if (key === undefined) {
      const violation = blockedViolation(config, { keyId: ref.keyId, modelId: 'default' }, slot);
      throw new LocalOnlyModelBlockedError(
        [violation ?? { path: slot, keyId: ref.keyId, modelId: 'default', reason: 'unknown-key' }],
        { slot },
      );
    }
    const model = key.models.find(picks);
    if (model === undefined) {
      throw new LocalOnlyModelBlockedError(
        [
          {
            path: slot,
            keyId: key.id,
            modelId: ref.modelId || 'default',
            reason: 'model-not-found',
          },
        ],
        { slot },
      );
    }
    return { keyId: key.id, modelId: model.id };
  }
  if (!isSentinelId(ref.modelId)) {
    const owner = localKeys.find((key) =>
      key.models.some((model) => model.id === ref.modelId && model.capability !== 'decision'),
    );
    if (owner !== undefined) return { keyId: owner.id, modelId: ref.modelId };
    const cloudOwner = config.keys.find((key) => key.models.some((m) => m.id === ref.modelId));
    const violation = cloudOwner
      ? blockedViolation(config, { keyId: cloudOwner.id, modelId: ref.modelId }, slot)
      : undefined;
    throw new LocalOnlyModelBlockedError(
      [
        violation ?? {
          path: slot,
          keyId: 'default',
          modelId: ref.modelId,
          reason: 'model-not-found',
        },
      ],
      { slot },
    );
  }
  for (const key of localKeys) {
    const model = key.models.find(picks);
    if (model) return { keyId: key.id, modelId: model.id };
  }
  throw new LocalOnlyModelBlockedError(
    [{ path: slot, keyId: 'default', modelId: 'default', reason: 'unknown-key' }],
    { slot, noLocalModel: true },
  );
}

/**
 * Resolve a model under the project's local-only policy. With the switch off (or no
 * project context) this is exactly `resolveModel`. With it on, concrete refs must name
 * an enabled model on a local non-decision connection; sentinels are rewritten to a
 * concrete local target (text capability unless the slot names image/embedding/rerank).
 */
export function resolveModelForProject(
  ref: ModelRef,
  opts: {
    projectPath?: string;
    config?: ModelConfig;
    slot?: string;
    capability?: ModelCapability;
    resolve?: typeof resolveModel;
  } = {},
): ResolvedModel {
  const { projectPath, slot = 'model' } = opts;
  const resolve = opts.resolve ?? resolveModel;
  if (!isProjectLocalOnly(projectPath)) {
    return opts.config === undefined ? resolve(ref) : resolve(ref, opts.config);
  }
  const config = opts.config ?? readModelConfigFromDisk();
  if (isSentinelRef(ref)) {
    const target = concreteLocalTarget(
      config,
      ref,
      slot,
      autoPickCapability(slot, opts.capability),
    );
    return resolve(target, scopeConfigForLocalOnly(projectPath, config));
  }
  const namedKey = config.keys.find((key) => key.id === ref.keyId);
  if (namedKey?.decision) {
    throw new LocalOnlyModelBlockedError(
      [{ path: slot, keyId: ref.keyId, modelId: ref.modelId, reason: 'protocol-not-local' }],
      { slot },
    );
  }
  const violation = blockedViolation(config, ref, slot);
  if (violation) throw new LocalOnlyModelBlockedError([violation], { slot });
  return resolve(ref, config);
}

/** Drop fallback entries that would leave local mode; order and surviving entries are preserved. */
export function filterLocalFallbacks(
  projectPath: string | undefined,
  config: ModelConfig,
  refs: readonly GenerateFallbackEntry[] | undefined,
): GenerateFallbackEntry[] {
  if (!refs || refs.length === 0) return [];
  if (!isProjectLocalOnly(projectPath)) return [...refs];
  return refs.filter((entry) => {
    if (blockedViolation(config, entry.ref, 'fallback')) return false;
    const key = config.keys.find((candidate) => candidate.id === entry.ref.keyId);
    return key !== undefined && !key.decision;
  });
}

/** Validate a concrete primary ref (or prove a local auto-pick exists) before any dispatch. */
export function assertRefLocalForProject(
  projectPath: string | undefined,
  config: ModelConfig,
  ref: ModelRef,
  slot?: string,
): void {
  if (!isProjectLocalOnly(projectPath)) return;
  if (isSentinelRef(ref)) {
    resolveModelForProject(ref, { projectPath, config, ...(slot ? { slot } : {}) });
    return;
  }
  const namedKey = config.keys.find((key) => key.id === ref.keyId);
  if (namedKey?.decision) {
    throw new LocalOnlyModelBlockedError(
      [
        {
          path: slot ?? 'model',
          keyId: ref.keyId,
          modelId: ref.modelId,
          reason: 'protocol-not-local',
        },
      ],
      slot ? { slot } : {},
    );
  }
  const violation = blockedViolation(config, ref, slot ?? 'model');
  if (violation) throw new LocalOnlyModelBlockedError([violation], slot ? { slot } : {});
}
