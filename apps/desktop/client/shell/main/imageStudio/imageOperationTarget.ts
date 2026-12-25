import type { ModelConfig, ModelRef } from '@closure/shared-contracts';
import type { ImageOperationPreparation, ImageOperationTarget } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { assertRefLocalForProject } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { ImageHttpTarget } from './imageOperation';
import { StudioError } from '@closure/media-research/imageStudio/store';
import { MODEL_CAPS } from '@closure/novelai-core/params';
import { INPAINT_MODELS } from '@closure/novelai-core/inpaint';
import { generationModel } from '@closure/media-research/imageStudio/novelAiUpstream/generation';

function captureTarget(ref: ModelRef, config: ModelConfig, projectPath?: string) {
  if (!ref.keyId || ref.keyId === 'default' || !ref.modelId || ref.modelId === 'default') {
    throw new StudioError(
      'invalid_input',
      'image operation requires an explicit selected connection and model',
    );
  }
  assertRefLocalForProject(projectPath, config, ref, 'image');
  const model = structuredClone(resolveModel(ref, config));
  if (
    !['openai-compatible', 'codex-cli'].includes(model.protocol) ||
    model.capability !== 'image'
  ) {
    throw new StudioError('unavailable', 'selected target has no admitted image transport');
  }
  const key = config.keys.find((value) => value.id === ref.keyId)!;
  const selected = key.models.find((value) => value.id === ref.modelId)!;
  const { models: _models, ...connection } = key;
  const imageApi = selected.imageApi;
  // These are the admitted wire operations. Account/model availability is
  // checked by the request; configuration never proves a remote entitlement.
  // Match an exact original wire model; hydrateParameters uses this same
  // wire-to-parameter mapping for V5 Full with effort Medium.
  const wireModel =
    imageApi === 'novelai' && generationModel(model.modelId) === model.modelId
      ? model.modelId
      : undefined;
  const parameterModel = wireModel?.replace(/-medium$/, '');
  const knownNovelAi =
    parameterModel && Object.hasOwn(MODEL_CAPS, parameterModel)
      ? MODEL_CAPS[parameterModel as keyof typeof MODEL_CAPS]
      : undefined;
  const managedReferences = {
    base: knownNovelAi?.img2img === true,
    vibe: Boolean(knownNovelAi && !model.modelId.startsWith('nai-diffusion-5-')),
    precise: knownNovelAi?.references === true,
    inpaint: Boolean(knownNovelAi && Object.hasOwn(INPAINT_MODELS, model.modelId)),
  };
  const capabilities = {
    generate: true,
    edit: managedReferences.base || managedReferences.inpaint,
    maxSamples: imageApi === 'novelai' ? (3 as const) : (1 as const),
  };
  const target: ImageOperationTarget = {
    carrier: model.protocol === 'codex-cli' ? 'codex-cli' : 'http',
    connectionId: model.keyId,
    modelId: model.modelId,
    configurationRevision: nativeSourceHash({ connection, model: selected }),
    executionIdentity: nativeSourceHash({ model, imageApi: imageApi ?? null, capabilities }),
  };
  return { target, model, capabilities, managedReferences, ...(imageApi ? { imageApi } : {}) };
}

function describeTarget(
  captured: ReturnType<typeof captureTarget>,
): Omit<ImageOperationPreparation, 'source'> {
  return {
    target: captured.target,
    capabilities: {
      generation: 'configured',
      referenceEdit: captured.capabilities.edit ? 'configured' : 'unverified',
      batch: captured.imageApi === 'novelai' ? 'configured' : 'unverified',
      admittedSamples: captured.capabilities.maxSamples,
      remoteVerification: 'unverified',
      managedReferences: captured.managedReferences,
    },
  };
}

/** One disk snapshot supplies both the public descriptor and private execution target. */
export function prepareImageOperationTarget(
  ref: ModelRef,
  projectPath?: string,
): Omit<ImageOperationPreparation, 'source'> {
  const captured = captureTarget(ref, readModelConfigFromDisk(), projectPath);
  return describeTarget(captured);
}

/** Read only the existing configuration. This never prepares a project or tests an account. */
export function readImageOperationGuideTargets(): import('@closure/shared-contracts/contracts/image-studio').ImageStudioGuideTarget[] {
  const config = readModelConfigFromDisk();
  return config.keys.flatMap((key) =>
    key.models
      .filter((model) => model.enabled && model.capability === 'image')
      .map((model) => {
        const supported = ['openai-compatible', 'codex-cli'].includes(key.protocol);
        const captured = supported
          ? captureTarget({ keyId: key.id, modelId: model.id }, config)
          : null;
        return {
          connectionId: key.id,
          modelId: model.id,
          label: `${key.name} / ${model.alias || model.id}`,
          capabilities: captured ? describeTarget(captured).capabilities : null,
        };
      }),
  );
}

/** Renderer identity is a proposal: resolve it again from actual current main config. */
export function resolveImageOperationTarget(
  requested: ImageOperationTarget,
  projectPath?: string,
): ImageHttpTarget {
  const ref = { keyId: requested.connectionId, modelId: requested.modelId };
  const captured = captureTarget(ref, readModelConfigFromDisk(), projectPath);
  if (nativeSourceHash(captured.target) !== nativeSourceHash(requested)) {
    throw new StudioError('conflict', 'image operation target configuration changed');
  }
  return {
    ...captured,
    assertCurrent() {
      const current = captureTarget(ref, readModelConfigFromDisk(), projectPath);
      if (nativeSourceHash(current.target) !== nativeSourceHash(captured.target)) {
        throw new StudioError('conflict', 'image operation target configuration changed');
      }
    },
  };
}
