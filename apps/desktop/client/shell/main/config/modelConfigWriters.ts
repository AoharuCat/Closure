import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  LOCAL_MODEL_PROTOCOLS,
  decisionRoutingConfigIssues,
  enhancedGenerationConfigIssues,
  enhancedGenerationConfigSchema,
  flatQuoted,
  isCliProtocol,
  isGoogleProtocol,
  modelConfigSaveSchema,
  parseFlatYaml,
  stringifyFlatYaml,
  type FlatConfigValue,
  type ModelConfig,
  type ModelRef,
} from '@closure/shared-contracts';
import { writeRequestTimeoutPolicySidecar } from '@closure/shell-core/ipc/requestTimeoutPolicyStore';
import { getLogger } from '@closure/shell-core/logger';
import type { CodexConfigPublication } from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedPublication';
import { invalidateCliDiscoveryCache } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { writeVaultFileSync } from '@closure/shell-core/security/strictSecretVault';
import {
  codexDeletionWitness,
  codexPublicationFile,
  codexPublicationSelection,
  registerCodexConfigWriter,
  sameCodexFile,
} from './codexConfigPublication';
import {
  encrypt,
  getKeysDir,
  getModelDir,
  invalidateModelConfigCache,
} from '@closure/shell-core/config/configPathsAndSecrets';
import {
  readModelConfig,
  registerLegacyProfileMigrator,
} from '@closure/shell-core/config/modelConfigReaders';
import {
  MODEL_DEFAULT_FIELDS,
  MODEL_PRICING_FIELDS,
  isSensitiveCustomHeader,
} from '@closure/shell-core/config/modelKeyFileReader';
import {
  writeDecisionRouting,
  writeEmbeddingBackend,
  writeEmbeddingModel,
  writeEnhancedGeneration,
  writeRerankModel,
  writeVisionModel,
} from '@closure/shell-core/config/modelSidecarConfigs';
import {
  normalizeTaskModelsForParse,
  readTaskModelPools,
  writeTaskModels,
} from '@closure/shell-core/config/taskModelSlots';

export function writeModelConfig(
  config: ModelConfig,
  publications: readonly CodexConfigPublication[] = [],
  opts?: { activePreset?: string },
): void {
  const keysDir = getKeysDir();
  if (!existsSync(keysDir)) mkdirSync(keysDir, { recursive: true });
  const existing = readModelConfig();
  const existingById = new Map(existing.keys.map((key) => [key.id, key]));

  const validIds = new Set(config.keys.map((k) => k.id));
  const publicationById = new Map(publications.map((proof) => [proof.providerId, proof]));

  // Remove deleted keys
  for (const file of readdirSync(keysDir).filter((f) => f.endsWith('.yaml'))) {
    const id = file.replace(/\.yaml$/, '');
    if (!validIds.has(id)) {
      const proof = publicationById.get(id);
      if (proof) {
        if (proof.after !== null || !sameCodexFile(codexPublicationFile(id), proof.originalFile))
          throw new Error('codex-login-stale-selection');
        const witness = codexDeletionWitness(proof);
        if (existsSync(witness)) throw new Error('codex-login-publication-uncertain');
        renameSync(codexPublicationFile(id), witness);
      } else if (existingById.has(id)) {
        rmSync(path.join(keysDir, file), { force: true });
      } else {
        getLogger().warn({ file }, 'configIpc: preserving unloaded key file instead of deleting');
      }
    }
  }

  // Write each key
  for (const key of config.keys) {
    const flat: Record<string, FlatConfigValue> = {
      id: key.id,
      name: key.name,
      protocol: key.protocol,
    };
    if (key.protocol === 'openai-chatgpt') {
      if (typeof key.timeoutSeconds === 'number') flat.timeoutSeconds = key.timeoutSeconds;
    } else if (isCliProtocol(key.protocol)) {
      if (key.cliExecutable) flat.cliExecutable = key.cliExecutable;
      if (key.cliConfigRef) flat.cliConfigRef = key.cliConfigRef;
    } else {
      const previous = existingById.get(key.id);
      const sameDecision = JSON.stringify(previous?.decision) === JSON.stringify(key.decision);
      const apiKey = key.apiKey || (sameDecision ? previous?.apiKey : undefined) || '';
      if (!isGoogleProtocol(key.protocol) || key.baseUrl) flat.baseUrl = key.baseUrl ?? '';
      if (key.protocol !== 'google-vertex') flat.apiKey = encrypt(apiKey);
      if (key.google) flat.google = flatQuoted(JSON.stringify(key.google));
      if (key.customHeaders && Object.keys(key.customHeaders).length > 0) {
        const prevHeaders = new Map(
          Object.entries(previous?.customHeaders ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        for (const [headerName, headerValue] of Object.entries(key.customHeaders)) {
          const prevVal = prevHeaders.get(headerName.toLowerCase());
          const effective =
            headerValue === '' &&
            prevVal !== undefined &&
            isSensitiveCustomHeader(headerName, prevVal)
              ? prevVal
              : headerValue;
          flat[`headers.${headerName}`] = flatQuoted(
            effective && isSensitiveCustomHeader(headerName, effective)
              ? encrypt(effective)
              : effective,
          );
        }
      }
      if (typeof key.timeoutSeconds === 'number') flat.timeoutSeconds = key.timeoutSeconds;
      if (key.streamingDisabled === true) flat.streamingDisabled = true;
      if (key.clientIdentity === 'pi-default' || key.clientIdentity === 'closure') {
        flat.clientIdentity = key.clientIdentity;
      }
      const localService = key.localService === true && LOCAL_MODEL_PROTOCOLS.has(key.protocol);
      if (localService) flat.localService = true;
    }
    if (key.verifySsl === true) flat.verifySsl = true;
    if (key.decision) {
      delete flat.baseUrl;
      flat.decision = flatQuoted(JSON.stringify(key.decision));
      if (key.decision.backend === 'semif') delete flat.apiKey;
    }
    if (key.providerTag) flat.providerTag = key.providerTag;
    key.models.forEach((model, i) => {
      flat[`models.${i}.id`] = model.id;
      flat[`models.${i}.capability`] = model.capability;
      flat[`models.${i}.alias`] = model.alias;
      flat[`models.${i}.enabled`] = model.enabled;
      if (model.imageApi !== undefined) flat[`models.${i}.imageApi`] = model.imageApi;
      if (model.defaults) {
        for (const field of MODEL_DEFAULT_FIELDS) {
          const value = model.defaults[field];
          if (typeof value === 'number') flat[`models.${i}.defaults.${field}`] = value;
        }
        if (typeof model.defaults.vision === 'boolean')
          flat[`models.${i}.defaults.vision`] = model.defaults.vision;
      }
      if (model.extraBody && Object.keys(model.extraBody).length > 0) {
        flat[`models.${i}.extraBody`] = JSON.stringify(model.extraBody);
      }
      if (model.pricing) {
        for (const field of MODEL_PRICING_FIELDS) {
          const value = model.pricing[field];
          if (typeof value === 'number') flat[`models.${i}.pricing.${field}`] = value;
        }
        if (model.pricing.currency) flat[`models.${i}.pricing.currency`] = model.pricing.currency;
        if (model.pricing.components)
          flat[`models.${i}.pricing.components`] = flatQuoted(
            JSON.stringify(model.pricing.components),
          );
      }
    });
    const proof = publicationById.get(key.id);
    const file = path.join(keysDir, `${key.id}.yaml`);
    if (proof) {
      if (
        JSON.stringify(codexPublicationSelection(key)) !== JSON.stringify(proof.after) ||
        !sameCodexFile(codexPublicationFile(key.id), proof.originalFile)
      )
        throw new Error('codex-login-stale-selection');
      flat.closureCodexPublication = proof.nonce;
    } else if (existsSync(file)) {
      const previousNonce = parseFlatYaml(readFileSync(file, 'utf8')).closureCodexPublication;
      if (typeof previousNonce === 'string' && /^[0-9a-f-]{36}$/.test(previousNonce))
        flat.closureCodexPublication = previousNonce;
    }
    writeVaultFileSync(file, stringifyFlatYaml(flat));
  }

  writeEmbeddingModel(config.embeddingModel);
  writeRerankModel(config.rerankModel, config.rerankBackend);
  writeVisionModel(config.visionModel);
  writeRequestTimeoutPolicySidecar(
    getModelDir(),
    config.requestTimeoutPolicy,
    invalidateModelConfigCache,
  );
  writeTaskModels(config.taskModels, { pools: config.pools, activePreset: opts?.activePreset });
  writeEnhancedGeneration(config.enhancedGeneration);
  writeDecisionRouting(config.decisionRouting);
  invalidateModelConfigCache();
  invalidateCliDiscoveryCache();
}

registerLegacyProfileMigrator((config) => writeModelConfig(config));
registerCodexConfigWriter(writeModelConfig);

/**
 * Parse a save-side `ModelConfig` while deferring `enhancedGeneration` cross-field
 * validation to the caller's `enhancedGenerationConfigIssues(..., { allowRuntimeDeterministicFallback: true })`.
 */
export function parseModelConfigForSave(raw: ModelConfig) {
  const normalized = normalizeTaskModelsForParse(raw);
  const rawEnhanced = Object.hasOwn(raw, 'enhancedGeneration') ? raw.enhancedGeneration : undefined;
  const parsedEnhanced =
    rawEnhanced === undefined ? undefined : enhancedGenerationConfigSchema.parse(rawEnhanced);
  const { enhancedGeneration: _omitEnhanced, ...withoutEnhanced } = normalized;
  const parsed = modelConfigSaveSchema.parse(withoutEnhanced);
  if (parsedEnhanced !== undefined) {
    parsed.enhancedGeneration = parsedEnhanced;
  }
  return parsed;
}

export function preservedActivePreset(
  before: ModelConfig,
  nextTaskModels: ModelConfig['taskModels'],
): string | undefined {
  return before.activePreset && JSON.stringify(nextTaskModels) === JSON.stringify(before.taskModels)
    ? before.activePreset
    : undefined;
}

export function assertModelConfigSaveKeyConstraints(
  parsed: ModelConfig,
  before: ModelConfig,
): void {
  if (parsed.enhancedGeneration) {
    const issues = enhancedGenerationConfigIssues(parsed.enhancedGeneration, parsed.keys, {
      allowRuntimeDeterministicFallback: true,
    });
    if (issues.length) throw new Error(`enhanced-generation-config-invalid:${issues.join('; ')}`);
  }
  if (parsed.decisionRouting) {
    const issues = decisionRoutingConfigIssues(parsed.decisionRouting, parsed.keys);
    if (issues.length) throw new Error(`decision-routing-config-invalid:${issues.join('; ')}`);
  }
  for (const key of parsed.keys) {
    if (
      !key.decision ||
      key.apiKey ||
      key.decision.backend === 'semif' ||
      key.decision.backend === 'llama-systemone'
    )
      continue;
    const previous = before.keys.find((old) => old.id === key.id);
    if (!previous?.apiKey || JSON.stringify(previous.decision) !== JSON.stringify(key.decision)) {
      throw new Error('decision-key-required-for-selected-connection');
    }
  }
  for (const key of parsed.keys) {
    if (isGoogleProtocol(key.protocol) && /^Bearer\s/i.test(key.apiKey ?? '')) {
      throw new Error('google-oauth-token-is-not-an-api-key');
    }
    if (!isGoogleProtocol(key.protocol) || key.protocol === 'google-vertex' || key.apiKey) continue;
    const previous = before.keys.find((old) => old.id === key.id);
    if (
      !previous?.apiKey ||
      previous.protocol !== key.protocol ||
      previous.baseUrl !== key.baseUrl ||
      previous.google?.identity !== key.google?.identity
    ) {
      throw new Error('google-endpoint-key-required-for-selected-identity');
    }
  }
}

/** Main-process atomic read-mutate-persist helper for internal services. */
export function updateModelConfigFromMain(
  mutator: (current: ModelConfig) => ModelConfig,
): ModelConfig {
  const before = readModelConfig();
  const candidate = mutator(structuredClone(before));
  const parsed = parseModelConfigForSave(candidate);
  if (!Object.hasOwn(candidate, 'enhancedGeneration')) {
    parsed.enhancedGeneration = before.enhancedGeneration;
  }
  if (!Object.hasOwn(candidate, 'decisionRouting')) {
    parsed.decisionRouting = before.decisionRouting;
  }
  assertModelConfigSaveKeyConstraints(parsed, before);
  const effectivePools = Object.hasOwn(candidate, 'pools') ? parsed.pools : readTaskModelPools();
  const effectiveRequestTimeoutPolicy = Object.hasOwn(candidate, 'requestTimeoutPolicy')
    ? parsed.requestTimeoutPolicy
    : before.requestTimeoutPolicy;
  const effectiveEmbeddingBackend = Object.hasOwn(candidate, 'embeddingBackend')
    ? parsed.embeddingBackend
    : before.embeddingBackend;
  const preserveActivePreset = preservedActivePreset(before, parsed.taskModels);
  writeModelConfig(
    { ...parsed, pools: effectivePools, requestTimeoutPolicy: effectiveRequestTimeoutPolicy },
    [],
    { activePreset: preserveActivePreset },
  );
  writeEmbeddingBackend(effectiveEmbeddingBackend);
  return readModelConfig();
}

/** Pure predicate: did the embedding-model designation change between two configs? */
export function embeddingModelChanged(
  before: ModelRef | undefined | null,
  after: ModelRef | undefined | null,
): boolean {
  const a = before ?? undefined;
  const b = after ?? undefined;
  if (a === undefined && b === undefined) return false;
  if (a === undefined || b === undefined) return true;
  return a.keyId !== b.keyId || a.modelId !== b.modelId;
}

/** Reindex every registered project's derived vector index under the newly-saved embedding model. */
export async function reindexAllForChangedModel(
  opts: { force?: boolean; configuredModelId?: string | null } = {},
): Promise<void> {
  const { rebuildRegisteredVectorSources } = await import('../db/vectorRebuild');
  const report = await rebuildRegisteredVectorSources({ force: opts.force });
  getLogger().info(
    {
      registeredWorks: report.registeredWorks,
      originalUnits: report.originalUnits,
      gaps: report.gaps,
      payloads: report.payloads,
    },
    'embedding sweep observed original writers; pending and unknown remain explicit',
  );
}

let embeddingConfigurationChanged: (() => void) | undefined;
/** Main owns selection synchronization and the subsequent target-generation rebuild. */
export function setEmbeddingConfigurationChanged(listener: (() => void) | undefined): void {
  embeddingConfigurationChanged = listener;
}

export function getEmbeddingConfigurationChanged(): (() => void) | undefined {
  return embeddingConfigurationChanged;
}

let craftKbLocaleReindexOverride: (() => Promise<void>) | null = null;
let craftKbLocaleReindexTimer: ReturnType<typeof setTimeout> | null = null;
let craftKbLocaleReindexAbort: AbortController | null = null;
let craftKbLocaleReindexGeneration = 0;

const CRAFT_KB_LOCALE_REINDEX_DEBOUNCE_MS = 1_500;

/** Test seam for observing or stubbing craft-kb locale hot-reindex without opening SQLite. */
export function _setCraftKbLocaleReindexForTest(fn: (() => Promise<void>) | null): void {
  craftKbLocaleReindexOverride = fn;
  if (craftKbLocaleReindexTimer !== null) {
    clearTimeout(craftKbLocaleReindexTimer);
    craftKbLocaleReindexTimer = null;
  }
  craftKbLocaleReindexAbort?.abort(new Error('craft-kb-locale-reindex-reset'));
  craftKbLocaleReindexAbort = null;
  craftKbLocaleReindexGeneration += 1;
}

export async function triggerCraftKbLocaleReindex(nextLocale: string): Promise<void> {
  if (craftKbLocaleReindexOverride) {
    try {
      await craftKbLocaleReindexOverride();
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), nextLocale },
        'craft KB hot-reindex skipped after locale change (non-fatal)',
      );
    }
    return;
  }
  if (craftKbLocaleReindexTimer !== null) {
    clearTimeout(craftKbLocaleReindexTimer);
    craftKbLocaleReindexTimer = null;
  }
  craftKbLocaleReindexAbort?.abort(new Error('craft-kb-locale-superseded'));
  craftKbLocaleReindexAbort = null;
  const generation = ++craftKbLocaleReindexGeneration;
  const timer = setTimeout(() => {
    craftKbLocaleReindexTimer = null;
    if (generation !== craftKbLocaleReindexGeneration) return;
    const controller = new AbortController();
    craftKbLocaleReindexAbort = controller;
    void (async () => {
      try {
        const { isDbOpen } = await import('@closure/storage-engine/db');
        if (
          !isDbOpen() ||
          controller.signal.aborted ||
          generation !== craftKbLocaleReindexGeneration
        )
          return;
        const { isEmbeddingSweepInflight, runWithEmbeddingSweepGate, waitForEmbeddingSweepIdle } =
          await import('@closure/storage-engine/db/embeddingSweepGate');
        const { scanAndReindexCraftKb } = await import('../db/closureCraftIndexer');
        while (isEmbeddingSweepInflight()) {
          await waitForEmbeddingSweepIdle();
          if (
            controller.signal.aborted ||
            generation !== craftKbLocaleReindexGeneration ||
            !isDbOpen()
          )
            return;
        }
        await runWithEmbeddingSweepGate(async () => {
          if (
            controller.signal.aborted ||
            generation !== craftKbLocaleReindexGeneration ||
            !isDbOpen()
          )
            return;
          await scanAndReindexCraftKb({ signal: controller.signal });
        });
      } catch (err) {
        if (controller.signal.aborted || generation !== craftKbLocaleReindexGeneration) return;
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err), nextLocale },
          'craft KB hot-reindex skipped after locale change (non-fatal)',
        );
      } finally {
        if (craftKbLocaleReindexAbort === controller) {
          craftKbLocaleReindexAbort = null;
        }
      }
    })();
  }, CRAFT_KB_LOCALE_REINDEX_DEBOUNCE_MS);
  (timer as { unref?: () => void }).unref?.();
  craftKbLocaleReindexTimer = timer;
}
