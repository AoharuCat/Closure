import type {
  ApiKeyEntry,
  ChatGPTSnapshot,
  CliDiscoveryResult,
  DocParserV2View,
  EmbeddingSettingsStatus,
  GuideOwnerRead,
  LocalLlamaResourceState,
  LocalLlamaResourceStatus,
  ModelConfig,
  OnboardingProgress,
  PreferencesPresence,
  RerankerResourceSnapshot,
} from '@closure/shared-contracts';
import type { ImageStudioGuideTarget } from '@closure/shared-contracts/contracts/image-studio';
import {
  isAutoProvisionedAntigravityKey,
  isManagedLocalDecisionKey,
} from '../../shared/model/antigravityAutoProvisionState';

export interface GuideOwners {
  models: GuideOwnerRead<ModelConfig>;
  chatGPT: GuideOwnerRead<ChatGPTSnapshot>;
  antigravityCli?: GuideOwnerRead<CliDiscoveryResult>;
  claudeCli?: GuideOwnerRead<CliDiscoveryResult>;
  embedding: GuideOwnerRead<EmbeddingSettingsStatus>;
  reranker: GuideOwnerRead<RerankerResourceSnapshot>;
  localLlama?: GuideOwnerRead<LocalLlamaResourceStatus>;
  parser: GuideOwnerRead<DocParserV2View>;
  images: GuideOwnerRead<readonly ImageStudioGuideTarget[]>;
  projects: GuideOwnerRead<number>;
}

/**
 * Aligns Onboarding CLI readiness strictly with Settings > Model (`ModelSettingsPage` /
 * `deriveAntigravityChannelState`): only an actual CLI discovery reporting an installed,
 * authenticated/catalog-ready binary counts as ready.
 */
export function isCliDiscoveryReady(
  protocol: 'antigravity-cli' | 'claude-code-cli',
  discovery: CliDiscoveryResult | undefined,
): boolean {
  if (!discovery || discovery.protocol !== protocol) return false;
  if (protocol === 'antigravity-cli') {
    return (
      discovery.status === 'ready' ||
      discovery.status === 'catalog' ||
      discovery.detail === 'cli-authenticated-catalog-generation-pending'
    );
  }
  return discovery.status === 'ready' || discovery.status === 'catalog';
}

export type GuideReadinessState =
  | 'loading'
  | 'unavailable'
  | 'unknown'
  | 'unconfigured'
  | 'configured'
  | 'retired'
  | 'downloading'
  | 'verifying'
  | 'verified'
  | 'ready'
  | 'failed'
  | 'cancelled'
  | 'missing'
  | 'unloaded';

export interface GuideReadinessItem {
  id: string;
  state: GuideReadinessState;
  reason?: string;
  totalBytes?: number | null;
  receivedBytes?: number | null;
  model?: string | null;
  quantization?: string | null;
  platformSupported?: boolean;
  runtimeAvailable?: boolean | null;
  weightsPresent?: boolean;
  boundAsDefaultDecision?: boolean;
  boundAsClassifier?: boolean;
}

function fromOwner<T>(
  id: string,
  owner: GuideOwnerRead<T>,
  derive: (value: T) => Omit<GuideReadinessItem, 'id'>,
): GuideReadinessItem {
  return owner.state === 'available'
    ? { id, ...derive(owner.value) }
    : { id, state: owner.state, reason: owner.reason };
}

export function isReadyTextModelKey(key: ApiKeyEntry): boolean {
  return (
    !isManagedLocalDecisionKey(key) &&
    !key.decision &&
    Array.isArray(key.models) &&
    key.models.some((model) => model.enabled !== false && model.capability === 'text')
  );
}

/** No tutorial progress is an input. Configured targets do not prove a request or entitlement. */
export function deriveGuideReadiness(input: GuideOwners): GuideReadinessItem[] {
  const modelRow = (id: string, accepts: (protocol: string) => boolean) =>
    fromOwner(id, input.models, (config) => ({
      state: config.keys.some((key) => isReadyTextModelKey(key) && accepts(key.protocol))
        ? 'configured'
        : 'unconfigured',
    }));

  const localLlamaOwner: GuideOwnerRead<LocalLlamaResourceStatus> = input.localLlama ?? {
    state: 'unavailable',
    reason: 'owner-port-unavailable',
  };

  const cliRow = (
    id: 'antigravity' | 'claude',
    protocol: 'antigravity-cli' | 'claude-code-cli',
    discovery: GuideOwnerRead<CliDiscoveryResult> | undefined,
  ): GuideReadinessItem => {
    if (!discovery) {
      return modelRow(id, (candidate) => candidate === protocol);
    }
    return fromOwner(id, discovery, (result) => {
      if (isCliDiscoveryReady(protocol, result)) {
        return { state: 'ready', reason: result.detail };
      }
      if (result.status === 'not-installed') {
        return { state: 'missing', reason: result.detail ?? 'not-installed' };
      }
      if (result.status === 'not-authenticated') {
        return { state: 'unconfigured', reason: result.detail ?? 'not-authenticated' };
      }
      if (result.status === 'unsupported-version') {
        return { state: 'failed', reason: result.detail ?? 'unsupported-version' };
      }
      return { state: 'unavailable', reason: result.detail ?? result.status };
    });
  };

  return [
    fromOwner('chatGPT', input.chatGPT, (snapshot) => {
      const selected = snapshot.connections.find(
        (row) => row.connectionId === snapshot.selectedConnectionId,
      );
      if (!selected) {
        const hasReadyConnection = snapshot.connections.some(
          (row) => row.status === 'connected' && row.plan === 'authorized',
        );
        return { state: hasReadyConnection ? 'configured' : 'unconfigured' };
      }
      if (selected.status !== 'connected') return { state: 'failed', reason: selected.status };
      if (selected.plan !== 'authorized') return { state: 'failed', reason: 'plan-not-authorized' };
      return { state: 'configured', reason: snapshot.catalog.error };
    }),
    modelRow('api', (protocol) => ['openai-compatible', 'anthropic-compatible'].includes(protocol)),
    cliRow('antigravity', 'antigravity-cli', input.antigravityCli),
    cliRow('claude', 'claude-code-cli', input.claudeCli),
    modelRow('googleStudio', (protocol) => protocol === 'google-studio'),
    modelRow('googleDeveloper', (protocol) => protocol === 'google-generative-ai'),
    modelRow('googleVertex', (protocol) => protocol === 'google-vertex'),
    fromOwner('codex', input.models, (config) => ({
      state: config.keys.some(
        (key) =>
          key.protocol === 'codex-cli' && key.models.some((model) => model.capability !== 'image'),
      )
        ? 'retired'
        : 'unconfigured',
    })),
    { id: 'sqliteGraph', state: 'ready', runtimeAvailable: true },
    fromOwner('embedding', input.embedding, (status) => {
      const detail = {
        totalBytes: status.catalog.totalBytes,
        receivedBytes: status.artifacts.receivedBytes,
        platformSupported: status.catalog.supported,
        model: status.catalog.model,
        reason:
          status.artifacts.errorCode ??
          status.runtime.errorCode ??
          status.activation.errorCode ??
          undefined,
      };
      if (status.backend === 'remote') return { ...detail, state: 'configured' };
      if (status.artifacts.phase === 'downloading') return { ...detail, state: 'downloading' };
      if (status.artifacts.phase === 'verifying') return { ...detail, state: 'verifying' };
      if (status.artifacts.phase === 'cancelled') return { ...detail, state: 'cancelled' };
      if (
        status.artifacts.phase === 'failed' ||
        status.runtime.phase === 'failed' ||
        status.activation.phase === 'failed' ||
        status.activation.phase === 'cleanup-failed'
      ) {
        return { ...detail, state: 'failed' };
      }
      if (status.runtime.phase === 'ready') {
        return { ...detail, state: status.vectorAdmission ? 'ready' : 'configured' };
      }
      if (status.runtime.phase === 'loading') return { ...detail, state: 'loading' };
      if (status.artifacts.phase === 'downloaded') return { ...detail, state: 'verified' };
      if (status.artifacts.phase === 'missing') return { ...detail, state: 'missing' };
      return { ...detail, state: 'unknown' };
    }),
    fromOwner('reranker', input.reranker, (status) => ({
      state: (
        {
          missing: 'missing',
          checking: 'verifying',
          ready: 'verified',
          downloading: 'downloading',
          loading: 'loading',
          loaded: 'ready',
          error: 'failed',
        } as const
      )[status.state],
      reason: status.error ?? status.runtimeReason,
      totalBytes: status.totalBytes,
      receivedBytes: status.receivedBytes,
      model: status.model,
      runtimeAvailable: status.runtimeAvailable,
    })),
    fromOwner('localLlama', localLlamaOwner, (status) => {
      const stateMap: Record<LocalLlamaResourceState, GuideReadinessState> = {
        missing: status.weightsPresent ? 'verified' : 'missing',
        checking: 'verifying',
        downloading: 'downloading',
        downloaded: 'verified',
        ready: status.boundAsDefaultDecision ? 'ready' : 'verified',
        loading: 'loading',
        loaded: 'ready',
        unloading: 'unloaded',
        error: 'failed',
      };
      return {
        state: stateMap[status.state],
        reason: status.error,
        totalBytes: status.totalBytes,
        receivedBytes: status.receivedBytes,
        model: status.displayName || status.modelId,
        quantization: status.quantization,
        runtimeAvailable: status.serverAvailable,
        weightsPresent:
          Boolean(status.weightsPresent) ||
          ['downloaded', 'ready', 'loading', 'loaded'].includes(status.state),
        boundAsDefaultDecision: Boolean(status.boundAsDefaultDecision),
        boundAsClassifier: Boolean(status.boundAsClassifier),
      };
    }),
    fromOwner('mineru', input.parser, (status) => ({
      state:
        status.readiness === 'ready'
          ? 'ready'
          : status.readiness === 'online-key-missing' ||
              status.readiness === 'self-hosted-url-missing'
            ? 'unconfigured'
            : status.readiness === 'local-runtime-not-ready'
              ? 'unloaded'
              : 'failed',
      reason: status.readiness,
      model:
        status.mode === 'local'
          ? status.local.tier
          : status.mode === 'self_hosted'
            ? 'self_hosted'
            : status.online.modelVersion,
    })),
    fromOwner('images', input.images, (targets) => ({
      state: targets.length ? 'configured' : 'unconfigured',
    })),
    // 1B has no published renderer migration snapshot in the current source.
    { id: 'migration', state: 'unavailable', reason: 'owner-port-unavailable' },
  ];
}

export function deriveGuideAudience(input: {
  preferences: PreferencesPresence;
  projects: GuideOwnerRead<number>;
  models: GuideOwnerRead<ModelConfig>;
  chatGPT: GuideOwnerRead<ChatGPTSnapshot>;
}): 'new' | 'existing' | 'unknown' {
  if (
    input.preferences === 'present' ||
    (input.projects.state === 'available' && input.projects.value > 0) ||
    (input.models.state === 'available' &&
      input.models.value.keys.some(
        (key) => !isManagedLocalDecisionKey(key) && !isAutoProvisionedAntigravityKey(key),
      )) ||
    (input.chatGPT.state === 'available' && input.chatGPT.value.connections.length > 0)
  ) {
    return 'existing';
  }
  if (
    input.preferences === 'absent' &&
    input.projects.state === 'available' &&
    input.models.state === 'available' &&
    input.chatGPT.state === 'available'
  ) {
    return 'new';
  }
  return 'unknown';
}

export function guideProgressForVersion(
  progress: OnboardingProgress | undefined,
  contentVersion: string,
): OnboardingProgress {
  return progress?.contentVersion === contentVersion
    ? progress
    : { contentVersion, status: 'not-started', sections: {} };
}
