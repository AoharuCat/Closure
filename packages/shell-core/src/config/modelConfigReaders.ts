import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  isCliProtocol,
  isGoogleProtocol,
  parseFlatYaml,
  resolveModelInfo,
  type ApiKeyEntry,
  type ModelConfig,
} from '@closure/shared-contracts';
import { getCachedModelConfig } from '../ipc/modelConfigCache';
import { readRequestTimeoutPolicySidecar } from '../ipc/requestTimeoutPolicyStore';
import { StrictSecretVaultError } from '../security/strictSecretVault';
import {
  DEFAULT_MODEL_CONFIG,
  SecretDecryptionError,
  decrypt,
  getKeysDir,
  getModelDir,
} from './configPathsAndSecrets';
import { isSensitiveCustomHeader, readKeyFile, readProtocol } from './modelKeyFileReader';
import {
  readDecisionRouting,
  readEmbeddingBackend,
  readEmbeddingModel,
  readEnhancedGeneration,
  readRerankAssignment,
  readVisionModel,
} from './modelSidecarConfigs';
import { readActiveTaskPreset, readTaskModelPools, readTaskModelSlots } from './taskModelSlots';

/**
 * Recompute deterministic derived fields (`alias` / `capability`) on load so
 * model-registry fixes self-heal without user action. Preserves non-empty CLI
 * aliases and explicit image routes.
 */
function healDerivedModelFields(keys: ApiKeyEntry[]): ApiKeyEntry[] {
  return keys.map((key) => ({
    ...key,
    models: key.models.map((m) => {
      if (
        key.decision ||
        m.imageApi === 'novelai' ||
        (isCliProtocol(key.protocol) && m.capability === 'image')
      )
        return m;
      const info = resolveModelInfo(m.id);
      if (isCliProtocol(key.protocol) && m.alias.trim()) {
        return { ...m, alias: m.alias, capability: info.capability };
      }
      return { ...m, alias: info.alias, capability: info.capability };
    }),
  }));
}

export function redactModelConfig(config: ModelConfig): ModelConfig {
  return {
    keys: config.keys.map((key) => ({
      ...key,
      apiKey: '',
      ...(key.customHeaders
        ? {
            customHeaders: Object.fromEntries(
              Object.entries(key.customHeaders).map(([n, v]) => [
                n,
                isSensitiveCustomHeader(n, v) ? '' : v,
              ]),
            ),
          }
        : {}),
    })),
    embeddingBackend: config.embeddingBackend,
    embeddingModel: config.embeddingModel,
    rerankModel: config.rerankModel,
    rerankBackend: config.rerankBackend,
    visionModel: config.visionModel,
    taskModels: config.taskModels,
    pools: config.pools,
    requestTimeoutPolicy: config.requestTimeoutPolicy,
    activePreset: config.activePreset,
    enhancedGeneration: config.enhancedGeneration,
    decisionRouting: config.decisionRouting,
  };
}

let legacyProfileMigrator: ((config: ModelConfig) => void) | undefined;

/** Registered by `modelConfigWriters.ts` to keep reader -> writer acyclic. */
export function registerLegacyProfileMigrator(writer: (config: ModelConfig) => void): void {
  legacyProfileMigrator = writer;
}

function migrateFromProfiles(): ModelConfig | null {
  const profilesDir = path.join(getModelDir(), 'profiles');
  if (!existsSync(profilesDir)) return null;

  const files = readdirSync(profilesDir).filter((f) => f.endsWith('.yaml'));
  if (files.length === 0) return null;

  const keys: ApiKeyEntry[] = [];
  for (const file of files) {
    try {
      const raw = parseFlatYaml(readFileSync(path.join(profilesDir, file), 'utf-8'));
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      if (!id) continue;

      const name = typeof raw.name === 'string' ? raw.name : id;
      const protocol = readProtocol(raw.protocol);
      const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl : '';
      const apiKey = typeof raw.apiKey === 'string' ? decrypt(raw.apiKey) : '';

      const models: ApiKeyEntry['models'] = [];
      for (let i = 0; ; i++) {
        const modelId = raw[`models.${i}.id`];
        if (typeof modelId !== 'string' || !modelId) break;
        const cap = raw[`models.${i}.capabilities`];
        const capability =
          typeof cap === 'string' && cap.includes('image')
            ? ('image' as const)
            : typeof cap === 'string' && cap.includes('video')
              ? ('video' as const)
              : ('text' as const);
        const alias =
          typeof raw[`models.${i}.alias`] === 'string'
            ? (raw[`models.${i}.alias`] as string)
            : modelId;
        models.push({ id: modelId, capability, alias, enabled: true });
      }

      if (models.length > 0) keys.push({ id, name, protocol, baseUrl, apiKey, models });
    } catch (error) {
      if (error instanceof SecretDecryptionError || error instanceof StrictSecretVaultError)
        throw error;
      // Skip malformed nonsecret files.
    }
  }

  if (keys.length === 0) return null;

  const config: ModelConfig = { keys };
  legacyProfileMigrator?.(config);
  return config;
}

function readModelConfigUncached(redactSecrets: boolean): ModelConfig {
  const sidecars = {
    enhancedGeneration: readEnhancedGeneration(),
    decisionRouting: readDecisionRouting(),
    embeddingBackend: readEmbeddingBackend(),
    embeddingModel: readEmbeddingModel(),
    ...readRerankAssignment(),
    visionModel: readVisionModel(),
    taskModels: readTaskModelSlots(),
    pools: readTaskModelPools(),
    requestTimeoutPolicy: readRequestTimeoutPolicySidecar(getModelDir()),
    activePreset: readActiveTaskPreset(),
  };
  const keysDir = getKeysDir();
  if (!existsSync(keysDir)) {
    const migrated = migrateFromProfiles();
    if (migrated) {
      const healed = { ...migrated, keys: healDerivedModelFields(migrated.keys), ...sidecars };
      return redactSecrets ? redactModelConfig(healed) : healed;
    }
    return { ...DEFAULT_MODEL_CONFIG, ...sidecars };
  }
  const files = readdirSync(keysDir).filter((f) => f.endsWith('.yaml'));
  const keys: ApiKeyEntry[] = [];
  for (const file of files) {
    const entry = readKeyFile(path.join(keysDir, file), redactSecrets);
    if (entry) keys.push(entry);
  }
  return { keys: healDerivedModelFields(keys), ...sidecars };
}

export function readModelConfig(options?: { readonly redactSecrets?: boolean }): ModelConfig {
  const redactSecrets = options?.redactSecrets === true;
  return getCachedModelConfig(redactSecrets ? 'redacted' : 'full', getModelDir(), () =>
    readModelConfigUncached(redactSecrets),
  );
}

export function readRedactedModelConfigFromDisk(): ModelConfig {
  return readModelConfig({ redactSecrets: true });
}

export function readModelConfigFromDisk(): ModelConfig {
  const config = readModelConfig();
  if (config.keys.some((key) => isGoogleProtocol(key.protocol) && !key.google)) {
    throw new Error('google-config-invalid: fix the selected Google connection');
  }
  return config;
}
