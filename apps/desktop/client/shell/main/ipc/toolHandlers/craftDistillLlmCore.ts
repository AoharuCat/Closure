import { ProtocolNotImplementedError } from '@closure/model-protocols';
import { createNativePipelineOperation } from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';
import { installCraftDistillLlmCore, type CraftDistillGenerateText } from './craftDistillPipeline';

export const CRAFT_DISTILL_DEFAULT_MAX_TOKENS = 8192;

const generateCraftDistill: CraftDistillGenerateText = async () => {
  throw new ProtocolNotImplementedError('pi operation: craft-distill-author-intake-required');
};

/** Only an explicit author action supplies the operation closure; watcher keys cannot grant it. */
export function installCraftDistillLlmCoreProduction(): void {
  installCraftDistillLlmCore({
    generateText: generateCraftDistill,
    createOperation: (options) =>
      createNativePipelineOperation(
        options,
        {
          extraction: {
            slot: 'extraction',
            apiDefaults: { maxOutputTokens: 16384, generation: { temperature: 0 } },
          },
          'review-judge': {
            slot: 'review-judge',
            apiDefaults: { maxOutputTokens: 4096, generation: { temperature: 0.2 } },
          },
        },
        CRAFT_DISTILL_DEFAULT_MAX_TOKENS,
      ),
  });
}
