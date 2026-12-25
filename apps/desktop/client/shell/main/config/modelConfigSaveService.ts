import { randomUUID } from 'node:crypto';
import type { ModelConfig } from '@closure/shared-contracts';
import {
  isEmbeddingSweepInflight,
  runWithEmbeddingSweepGate,
} from '@closure/storage-engine/db/embeddingSweepGate';
import { getLogger } from '@closure/shell-core/logger';
import {
  CodexConfigNotPublishedError,
  type CodexConfigPublication,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedPublication';
import {
  codexFileIdentity,
  codexPublicationFile,
  codexPublicationSelection,
  getCodexLoginConnectionChangeHandler,
  inspectCodexConfigPublication,
  sameCodexFile,
} from './codexConfigPublication';
import { readModelConfig } from '@closure/shell-core/config/modelConfigReaders';
import {
  assertModelConfigSaveKeyConstraints,
  embeddingModelChanged,
  getEmbeddingConfigurationChanged,
  parseModelConfigForSave,
  preservedActivePreset,
  reindexAllForChangedModel,
  writeModelConfig,
} from './modelConfigWriters';
import { writeEmbeddingBackend } from '@closure/shell-core/config/modelSidecarConfigs';
import { readTaskModelPools } from '@closure/shell-core/config/taskModelSlots';

/**
 * Full IPC save pipeline for `config:save-model`, preserving Codex publication
 * witnesses, embedding configuration observer semantics, and background reindex gating.
 */
export async function saveModelConfigFromIpc(config: ModelConfig): Promise<void> {
  const selectionObserver = getEmbeddingConfigurationChanged();
  const resolveEmbedding = selectionObserver
    ? (await import('../ipc/modelGatewayIpc')).resolveEmbeddingModel
    : undefined;
  const before = readModelConfig();
  const parsed = parseModelConfigForSave(config);
  parsed.enhancedGeneration ??= before.enhancedGeneration;
  parsed.decisionRouting ??= before.decisionRouting;
  assertModelConfigSaveKeyConstraints(parsed, before);

  const effectivePools = parsed.pools !== undefined ? parsed.pools : readTaskModelPools();
  const effectiveRequestTimeoutPolicy = Object.hasOwn(config, 'requestTimeoutPolicy')
    ? parsed.requestTimeoutPolicy
    : before.requestTimeoutPolicy;
  const effectiveEmbeddingBackend = Object.hasOwn(config, 'embeddingBackend')
    ? parsed.embeddingBackend
    : before.embeddingBackend;
  const preserveActivePreset = preservedActivePreset(before, parsed.taskModels);
  const publications: CodexConfigPublication[] = [];
  for (const old of before.keys) {
    if (old.protocol !== 'codex-cli' || !old.cliConfigRef?.startsWith('codex-dedicated:v1:'))
      continue;
    const next = parsed.keys.find((key) => key.id === old.id);
    if (
      !next ||
      JSON.stringify(codexPublicationSelection(next)) !==
        JSON.stringify(codexPublicationSelection(old))
    ) {
      publications.push({
        providerId: old.id,
        nonce: randomUUID(),
        before: codexPublicationSelection(old),
        after: next ? codexPublicationSelection(next) : null,
        originalFile: codexFileIdentity(codexPublicationFile(old.id)),
      });
    }
  }
  let consumed = false;
  const publish = () => {
    if (consumed) throw new Error('codex-login-invalid-operation');
    consumed = true;
    try {
      if (
        JSON.stringify(readModelConfig()) !== JSON.stringify(before) ||
        publications.some(
          (proof) => !sameCodexFile(codexPublicationFile(proof.providerId), proof.originalFile),
        )
      ) {
        throw new CodexConfigNotPublishedError();
      }
    } catch {
      throw new CodexConfigNotPublishedError();
    }
    writeModelConfig(
      { ...parsed, pools: effectivePools, requestTimeoutPolicy: effectiveRequestTimeoutPolicy },
      publications,
      { activePreset: preserveActivePreset },
    );
    if (publications.some((proof) => inspectCodexConfigPublication(proof) !== 'published'))
      throw new Error('codex-login-publication-uncertain');
  };
  const codexConnectionChange = getCodexLoginConnectionChangeHandler();
  try {
    if (codexConnectionChange) await codexConnectionChange(publications, publish);
    else if (publications.length) throw new Error('codex-login-publication-unavailable');
    else publish();
  } catch (error) {
    if (
      consumed &&
      !(error instanceof CodexConfigNotPublishedError) &&
      publications.some((proof) => inspectCodexConfigPublication(proof) !== 'unpublished')
    ) {
      throw new Error('codex-login-publication-uncertain', { cause: error });
    }
    throw error;
  }
  if (!consumed) throw new Error('codex-login-write-unconfirmed');
  if (selectionObserver && resolveEmbedding) {
    writeEmbeddingBackend(effectiveEmbeddingBackend);
    try {
      const fingerprint = (value: ModelConfig) =>
        JSON.stringify([value.embeddingBackend ?? 'remote', resolveEmbedding(value)]);
      if (fingerprint(before) !== fingerprint(readModelConfig())) {
        void Promise.resolve(selectionObserver()).catch((error) => {
          getLogger().warn({ err: error }, 'embedding configuration observer failed');
        });
      }
    } catch (error) {
      getLogger().warn({ err: error }, 'embedding configuration observer failed');
    }
    return;
  }

  if (embeddingModelChanged(before.embeddingModel, parsed.embeddingModel)) {
    if (isEmbeddingSweepInflight()) {
      getLogger().warn(
        'closure reindexAll: sweep already in flight - deferring model-swap rebuild to next launch reconcile',
      );
    } else {
      const configuredModelId = parsed.embeddingModel?.modelId ?? null;
      void runWithEmbeddingSweepGate(() => reindexAllForChangedModel({ configuredModelId })).catch(
        (err) => {
          getLogger().warn(
            { err: err instanceof Error ? err.message : String(err) },
            'closure reindexAll: unexpected failure after embedding-model change',
          );
        },
      );
    }
  }
  writeEmbeddingBackend(effectiveEmbeddingBackend);
}
