// NovelAIPromptStudio v1.9.14, commit 2d6b5660d54340ab1c91a29071b7d965bf116989; GPL-3.0-only.
// Bounded pure compiler extraction; provenance and explicit patches: SOURCE.json in the delivery packet.
import { resolveRandomProject } from './randomPrompt.js';
import {
  hydrateParameters,
  normalizeSettings,
  rawParameters,
  gridCenter,
  HINTS,
} from './params.js';
import {
  buildGenerationRequest,
  generationModel,
  validateGenerationRequest,
} from './generation.js';
import { getPromptScopes, promptForTransmission } from '@closure/novelai-core/promptStructure';
import {
  expandDraftAutomaticPrompt,
  stripAutomaticAtBoundary,
} from '@closure/novelai-core/novelaiAutoPrompt';
import { MODEL_CAPS } from '@closure/novelai-core/params';

/** @param {unknown} project @param {{ seed?: number, pools?: unknown[], sample?: boolean }} [options] */
export async function buildProjectRequest(project, { seed, pools = [], sample = true } = {}) {
  const template = hydrateParameters(project);
  const resolved = resolveRandomProject(template, pools, sample ? undefined : () => 0);
  const p = hydrateParameters(resolved.project),
    settings = normalizeSettings(p.params),
    refs = p.references;
  if (refs.base || refs.vibes.length || refs.precise.length)
    throw new Error('novelai-managed-reference-preparation-not-admitted');
  const medium = settings.effort === 'Medium',
    model = settings.model + (medium ? '-medium' : '');
  if (refs.vibes.length && refs.precise.length) throw new Error('Vibe 与精确参考不能同时使用');
  if (refs.vibes.length > 16 || refs.precise.length > 16) throw new Error('参考图超过上限');
  if (
    (refs.vibes.length && settings.model.startsWith('nai-diffusion-5-')) ||
    (refs.precise.length && !MODEL_CAPS[settings.model].references)
  )
    throw new Error('这个模型不支持参考图');
  if ((p.prompt_structure?.characters.length || 0) > MODEL_CAPS[settings.model].maxCharacters)
    throw new Error('角色数量超过模型上限');
  const raw = rawParameters(p);
  // Reference arrays are reconstructed from the draft; removed references must not reappear.
  for (const key of Object.keys(raw))
    if (key.startsWith('reference_') || key.startsWith('director_reference_')) delete raw[key];
  const scopes = getPromptScopes(p);
  const text = (key, fallback) => {
    const s = scopes.find((s) => s.key === key);
    const value = stripAutomaticAtBoundary(
      fallback,
      s?.automation,
      generationModel(
        p.prompt_structure?.novelai_auto?.model || raw.model_name || raw.model || p.metadata.model,
      ),
    );
    return promptForTransmission(value || '', p, key);
  };
  let prompt = text('base:prompt', p.metadata.prompt_raw),
    negative = medium ? '' : text('base:undesired', p.metadata.negative_prompt);
  ({ prompt, negative } = expandDraftAutomaticPrompt(
    prompt,
    negative,
    model,
    settings.quality,
    settings.uc,
  ));
  Object.assign(raw, {
    steps: settings.steps,
    scale: settings.scale,
    sampler: settings.sampler,
    noise_schedule: settings.noise || 'karras',
    tag_hint_qt: HINTS[settings.quality],
    tag_hint_uc_preset: HINTS[settings.uc],
  });
  // Unknown Standard UC has no known template; preserve its hint until explicitly changed.
  if (
    !medium &&
    settings.uc === 'None' &&
    p.keptParameters.some(([key, value]) => key === 'tag_hint_uc_preset' && value === '1')
  )
    raw.tag_hint_uc_preset = 1;
  if (settings.rescale === null) delete raw.cfg_rescale;
  else raw.cfg_rescale = settings.rescale;
  const edits = {
    prompt,
    negative,
    width: p.metadata.width,
    height: p.metadata.height,
    ...(seed !== undefined ? { seed } : {}),
  };
  for (const [key, field, base] of [
    ['v4_prompt', 'prompt_raw', prompt],
    ['v4_negative_prompt', 'undesired_raw', negative],
  ]) {
    edits[key] = {
      caption: {
        base_caption: base,
        char_captions: (p.prompt_structure?.characters || []).map((c) => ({
          char_caption:
            medium && field === 'undesired_raw'
              ? ''
              : promptForTransmission(
                  c[field] || '',
                  p,
                  `character:${c.id}:${field === 'prompt_raw' ? 'prompt' : 'undesired'}`,
                ),
          centers: [gridCenter(settings.positions[c.id] || 'C3')],
        })),
      },
      ...(key === 'v4_prompt'
        ? { use_coords: !settings.aiPositions, use_order: raw.v4_prompt?.use_order ?? true }
        : {
            legacy_uc:
              settings.model.startsWith('nai-diffusion-4-') &&
              !settings.model.startsWith('nai-diffusion-4-5-'),
          }),
    };
  }
  const request = buildGenerationRequest(raw, model, edits),
    parameters = request.parameters;
  if (!settings.model.startsWith('nai-diffusion-5-')) {
    delete parameters.straight_alpha;
    delete parameters.tag_hint_transparent_background;
  }
  if (medium) delete parameters.cfg_rescale;
  validateGenerationRequest(request);
  // Local estimate information is deliberately outside the API payload.
  return {
    request,
    pendingEncodes: 0,
    project: {
      ...p,
      metadata: template.metadata,
      prompt_structure: template.prompt_structure,
      tags: template.tags,
    },
    random: resolved.record,
  };
}
