import { ProtocolNotImplementedError } from '@closure/model-protocols';
import { createNativePipelineOperation } from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';
import { installMaterialLLMCore, type MaterialGenerateText } from './materialIngest';

export const MATERIAL_FALLBACK_MAX_TOKENS = 4096;

const generateChapterFallback: MaterialGenerateText = async () => {
  throw new ProtocolNotImplementedError('pi operation: material-author-intake-required');
};

/** Low-confidence autonomous scans remain honest without author authority; no paid fallback. */
export function installMaterialLLMCoreProduction(): void {
  installMaterialLLMCore({
    generateText: generateChapterFallback,
    createOperation: (options) =>
      createNativePipelineOperation(
        options,
        {
          extraction: {
            slot: 'extraction',
            apiDefaults: { maxOutputTokens: 8000, generation: { temperature: 0 } },
          },
        },
        MATERIAL_FALLBACK_MAX_TOKENS,
      ),
  });
}
