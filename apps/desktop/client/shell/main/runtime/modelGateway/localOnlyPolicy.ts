import {
  isLocalProviderKey,
  validateLocalRef,
  type GenerateFallbackEntry,
  type ModelConfig,
  type ModelRef,
  type ResolvedModel,
  type TaskPresetLocalViolation,
  type TaskPresetLocalViolationReason,
} from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '../../ipc/configIpc';
import { isProjectLocalOnly } from '../../sync/projectLocalOnlyPolicy';
import { resolveModel } from './modelResolution';

export { isProjectLocalOnly };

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

const isSentinelRef = (ref: ModelRef): boolean =>
  !ref.keyId || ref.keyId === 'default' || !ref.modelId || ref.modelId === 'default';

function localScopeKeys(config: ModelConfig) {
  return config.keys.filter((key) => !key.decision && isLocalProviderKey(key));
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
 * Resolve a model under the project's local-only policy. With the switch off (or no
 * project context) this is exactly `resolveModel`. With it on, concrete refs must name
 * an enabled model on a local non-decision connection; sentinels auto-pick local keys only.
 */
export function resolveModelForProject(
  ref: ModelRef,
  opts: {
    projectPath?: string;
    config?: ModelConfig;
    slot?: string;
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
    const scoped = scopeConfigForLocalOnly(projectPath, config);
    const hasAutoCandidate = scoped.keys.some((key) =>
      key.models.some((model) => model.enabled !== false && model.capability !== 'decision'),
    );
    if (!hasAutoCandidate) {
      const explicitKey =
        ref.keyId && ref.keyId !== 'default'
          ? config.keys.find((candidate) => candidate.id === ref.keyId)
          : undefined;
      const violation = explicitKey
        ? blockedViolation(config, { keyId: ref.keyId, modelId: ref.modelId || 'default' }, slot)
        : undefined;
      throw new LocalOnlyModelBlockedError(
        violation
          ? [violation]
          : [
              {
                path: slot,
                keyId: ref.keyId || 'default',
                modelId: ref.modelId || 'default',
                reason: 'unknown-key',
              },
            ],
        { slot, noLocalModel: violation === undefined },
      );
    }
    const keyIdIsSentinel = !ref.keyId || ref.keyId === 'default';
    if (keyIdIsSentinel) return resolve(ref, scoped);
    const targetKey = scoped.keys.find((key) => key.id === ref.keyId);
    if (targetKey === undefined) {
      throw new LocalOnlyModelBlockedError([], { slot, noLocalModel: true });
    }
    const model = targetKey.models.find(
      (candidate) => candidate.enabled !== false && candidate.capability !== 'decision',
    );
    if (model === undefined) {
      throw new LocalOnlyModelBlockedError(
        [
          {
            path: slot,
            keyId: targetKey.id,
            modelId: ref.modelId || 'default',
            reason: 'model-not-found',
          },
        ],
        { slot },
      );
    }
    return resolve({ keyId: targetKey.id, modelId: model.id }, scoped);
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
