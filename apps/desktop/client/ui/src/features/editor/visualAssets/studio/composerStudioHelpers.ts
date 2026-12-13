import type { VisualProviderEngine } from '@closure/shared-contracts';
import type {
  AtlasImageStudioLaunchBrief,
  VisualDeriveVariantRequest,
} from './StudioOperationPanel';
import type {
  CompiledCharCaptionDraft,
  ComposerCompiledPayloadDraft,
} from './visualStudioDraftStore';
import { DEFAULT_VISUAL_NEGATIVE_PROMPT } from './visualStudioWave6Helpers';

export const V5_CONTROL_TAG_OPTIONS = [
  { tag: 'very aesthetic', labelKey: 'imageStudio.workbench.cabin.ctrlVeryAesthetic' },
  { tag: 'masterpiece', labelKey: 'imageStudio.workbench.cabin.ctrlMasterpiece' },
  { tag: 'high complexity', labelKey: 'imageStudio.workbench.cabin.ctrlHighComplexity' },
  { tag: 'cinematic lighting', labelKey: 'imageStudio.workbench.cabin.ctrlCinematicLight' },
  { tag: 'depth of field', labelKey: 'imageStudio.workbench.cabin.ctrlDepthOfField' },
  { tag: 'rim lighting', labelKey: 'imageStudio.workbench.cabin.ctrlRimLight' },
  { tag: 'dynamic angle', labelKey: 'imageStudio.workbench.cabin.ctrlDynamicAngle' },
  { tag: 'detailed background', labelKey: 'imageStudio.workbench.cabin.ctrlDetailedBg' },
] as const;

export function selectCompiledPayloadForEngine(
  result: {
    novelAi: {
      baseCaption: string;
      negativeCaption?: string;
      charCaptions?: ReadonlyArray<{
        charCaption?: string;
        caption?: string;
        negativeCaption?: string;
        centers: ReadonlyArray<{ x: number; y: number }>;
      }>;
      useCoords?: boolean;
    };
    openaiGptImage15?: { prompt: string; avoidances?: readonly string[] };
    googleGeminiImagen4?: { prompt: string; avoidances?: readonly string[] };
  },
  engine: VisualProviderEngine,
): ComposerCompiledPayloadDraft {
  if (engine === 'openai_gpt_image_1_5' && result.openaiGptImage15?.prompt?.trim()) {
    return {
      positive: result.openaiGptImage15.prompt.trim(),
      negative:
        result.openaiGptImage15.avoidances?.filter(Boolean).join(', ') ||
        DEFAULT_VISUAL_NEGATIVE_PROMPT,
    };
  }
  if (engine === 'google_gemini_imagen_4' && result.googleGeminiImagen4?.prompt?.trim()) {
    return {
      positive: result.googleGeminiImagen4.prompt.trim(),
      negative:
        result.googleGeminiImagen4.avoidances?.filter(Boolean).join(', ') ||
        DEFAULT_VISUAL_NEGATIVE_PROMPT,
    };
  }
  const charCaptions: CompiledCharCaptionDraft[] = Array.isArray(result.novelAi.charCaptions)
    ? result.novelAi.charCaptions
        .map((c) => ({
          charCaption: (c.charCaption ?? c.caption ?? '').trim(),
          ...(c.negativeCaption ? { negativeCaption: c.negativeCaption } : {}),
          centers: c.centers,
        }))
        .filter((c) => c.charCaption.length > 0)
    : [];
  return {
    positive: result.novelAi.baseCaption,
    negative: result.novelAi.negativeCaption || DEFAULT_VISUAL_NEGATIVE_PROMPT,
    ...(charCaptions.length > 0 ? { charCaptions } : {}),
    ...(typeof result.novelAi.useCoords === 'boolean'
      ? { useCoords: result.novelAi.useCoords }
      : {}),
  };
}

export function buildAtlasReturnHandler(input: {
  atlasLaunchBrief: AtlasImageStudioLaunchBrief | null;
  focusWorldMap:
    | ((
        projectPath: string,
        target:
          | { kind: 'object'; objectId: string; mapId?: string }
          | { kind: 'location-card'; assetCardId: string; mapId?: string },
        opts: { returnOrigin: { page: 'image_gen'; label: string } },
      ) => void)
    | undefined;
  projectPath: string;
  returnLabel: string;
}): (() => void) | undefined {
  const { atlasLaunchBrief, focusWorldMap, projectPath, returnLabel } = input;
  if (!atlasLaunchBrief || typeof focusWorldMap !== 'function') return undefined;
  if (!atlasLaunchBrief.objectId && !atlasLaunchBrief.locationCardId) return undefined;
  return () => {
    if (atlasLaunchBrief.objectId) {
      focusWorldMap(
        projectPath,
        {
          kind: 'object',
          objectId: atlasLaunchBrief.objectId,
          ...(atlasLaunchBrief.sourceMapId ? { mapId: atlasLaunchBrief.sourceMapId } : {}),
        },
        { returnOrigin: { page: 'image_gen', label: returnLabel } },
      );
    } else if (atlasLaunchBrief.locationCardId) {
      focusWorldMap(
        projectPath,
        {
          kind: 'location-card',
          assetCardId: atlasLaunchBrief.locationCardId,
          ...(atlasLaunchBrief.sourceMapId ? { mapId: atlasLaunchBrief.sourceMapId } : {}),
        },
        { returnOrigin: { page: 'image_gen', label: returnLabel } },
      );
    }
  };
}

export function defaultDerivePromptForKind(kind: VisualDeriveVariantRequest['kind']): string {
  switch (kind) {
    case 'inpaint':
      return 'masterpiece, best quality, seamless local inpaint refinement, preserve subject identity and lighting consistency';
    case 'lighting_variant':
      return 'masterpiece, best quality, cinematic lighting variation, dramatic atmosphere shift, preserve composition and architecture';
    case 'outpaint':
      return 'masterpiece, best quality, seamless canvas outpainting, expand background environment naturally, consistent perspective';
  }
}
