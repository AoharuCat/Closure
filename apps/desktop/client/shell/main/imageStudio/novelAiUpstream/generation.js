// NovelAIPromptStudio v1.9.14, commit 2d6b5660d54340ab1c91a29071b7d965bf116989; GPL-3.0-only.
// Bounded pure compiler extraction; provenance and explicit patches: SOURCE.json in the delivery packet.
import crypto from 'node:crypto';
import { expandV5AutomaticPrompt } from '@closure/novelai-core/novelaiAutoPrompt';
import { validParameterNumber, MEDIUM_FIXED } from '@closure/novelai-core/params';
// Explicit allowlists: image metadata also contains internal, non-request fields.
const COMMON = [
  'width',
  'height',
  'steps',
  'scale',
  'sampler',
  'cfg_rescale',
  'noise_schedule',
  'dynamic_thresholding',
  'deliberate_euler_ancestral_bug',
  'prefer_brownian',
  'legacy_v3_extend',
  'skip_cfg_above_sigma',
  'sm',
  'sm_dyn',
  'v4_prompt',
  'v4_negative_prompt',
  'tag_hint_qt',
  'tag_hint_uc_preset',
];
const V5 = [
  'straight_alpha',
  'tag_hint_qt',
  'tag_hint_uc_preset',
  'tag_hint_transparent_background',
];
const VIBE = [
  'reference_image_multiple',
  'reference_strength_multiple',
  'reference_information_extracted_multiple',
];
export const GENERATION_MODELS = Object.freeze(
  Object.fromEntries(
    [
      'nai-diffusion-5-full',
      'nai-diffusion-5-full-medium',
      'nai-diffusion-5-curated',
      'nai-diffusion-4-5-full',
      'nai-diffusion-4-5-curated',
      'nai-diffusion-4-full',
      'nai-diffusion-4-curated-preview',
    ].map((model) => [
      model,
      [...COMMON, ...(model.includes('-5-') && !model.includes('-4-5-') ? V5 : VIBE)],
    ]),
  ),
);

export function generationModel(value) {
  const text = String(value || '')
    .toLowerCase()
    .replace(/-inpainting$/, '');
  if (GENERATION_MODELS[text]) return text;
  if (/medium|93f4bd30|70ab5786/.test(text)) return 'nai-diffusion-5-full-medium';
  if (/657484a5|0adf9ab7/.test(text)) return 'nai-diffusion-5-full';
  if (/db276663/.test(text)) return 'nai-diffusion-5-curated';
  if (/37442fca|4f49ec75|ca4b7203|79f47848|f6302a9d/.test(text)) return 'nai-diffusion-4-full';
  if (/c02d4f98|5ab81c7c|b5a2a797/.test(text)) return 'nai-diffusion-4-5-curated';
  if (/7abffa2a|c1ccba86|770a9e12/.test(text)) return 'nai-diffusion-4-curated-preview';
  if (/4bde2a90|1229b44f|b9f340fd|f3d95188/.test(text)) return 'nai-diffusion-4-5-full';
  const version = /(?:diffusion\s*|\bv)(4\.5|4|5)\b/.exec(text)?.[1];
  if (!version) return null;
  if (!/curated|精选|full|完整/.test(text)) return null;
  const curated = /curated|精选/.test(text);
  const model = `nai-diffusion-${version.replace('.', '-')}-${curated ? (version === '4' ? 'curated-preview' : 'curated') : 'full'}`;
  return GENERATION_MODELS[model] ? model : null;
}

export function normalizeVibeParameters(raw) {
  const images = raw.reference_image_multiple || [];
  if (
    !Array.isArray(images) ||
    Math.max(
      raw.reference_strength_multiple?.length || 0,
      raw.reference_information_extracted_multiple?.length || 0,
    ) > images.length ||
    Array.from(images).some((x) => typeof x !== 'string' || !x)
  )
    throw new Error('这张图的 Vibe 编码没有保存在图片里');
  if (!images.length) return { ...raw };
  return {
    ...raw,
    reference_strength_multiple: images.map((_, i) => raw.reference_strength_multiple?.[i] ?? 0.6),
    reference_information_extracted_multiple: images.map(
      (_, i) => raw.reference_information_extracted_multiple?.[i] ?? 1,
    ),
  };
}

export function generationUnavailable(raw, model) {
  if (!GENERATION_MODELS[model]) return '这个模型暂不支持生成';
  if (Object.keys(raw).some((key) => key.startsWith('director_reference_') && raw[key]?.length))
    return '带参考图的图暂不支持生成';
  try {
    normalizeVibeParameters(raw);
  } catch (error) {
    return error.message;
  }
  if (
    raw.reference_image_multiple?.length &&
    !GENERATION_MODELS[model].includes('reference_image_multiple')
  )
    return '这个模型暂不支持生成';
  return '';
}

export function buildGenerationRequest(raw, model, edits = {}) {
  const unavailable = generationUnavailable(raw, model);
  if (unavailable) throw new Error(unavailable);
  const parameters = Object.fromEntries(
    GENERATION_MODELS[model]
      .filter((key) => raw[key] !== undefined)
      .map((key) => [key, structuredClone(raw[key])]),
  );
  Object.assign(parameters, normalizeVibeParameters(parameters));
  let prompt = edits.prompt ?? raw.prompt ?? raw.v4_prompt?.caption?.base_caption ?? '';
  let negative =
    edits.negative ??
    raw.uc ??
    raw.negative_prompt ??
    raw.v4_negative_prompt?.caption?.base_caption ??
    '';
  ({ prompt, negative } = expandV5AutomaticPrompt(prompt, negative, model, raw));
  Object.assign(parameters, {
    params_version: 4,
    prompt,
    negative_prompt: negative,
    seed: edits.seed ?? crypto.randomInt(0, 0x100000000),
    n_samples: 1,
  });
  for (const [key, value] of [
    ['v4_prompt', prompt],
    ['v4_negative_prompt', negative],
  ]) {
    parameters[key] ??= { caption: { base_caption: value, char_captions: [] } };
    // Keep unmodified captions and coordinate flags exactly as stored in the PNG.
    if (edits[key] !== undefined) parameters[key] = structuredClone(edits[key]);
    if (
      model.startsWith('nai-diffusion-5-') ||
      edits[key === 'v4_prompt' ? 'prompt' : 'negative'] !== undefined
    )
      parameters[key].caption.base_caption = value;
  }
  // Match the official client's model capabilities, rather than forwarding PNG-only options.
  delete parameters.sm;
  delete parameters.sm_dyn;
  parameters.dynamic_thresholding = false;
  if (parameters.sampler === 'ddim') parameters.sampler = 'k_euler_ancestral';
  if (model.startsWith('nai-diffusion-5-')) {
    parameters.noise_schedule = 'karras';
    delete parameters.skip_cfg_above_sigma;
  }
  if (parameters.sampler === 'k_euler_ancestral' && parameters.noise_schedule !== 'native') {
    parameters.deliberate_euler_ancestral_bug = false;
    parameters.prefer_brownian = true;
  }
  parameters.v4_prompt.use_coords ??= false;
  parameters.v4_prompt.use_order ??= true;
  parameters.v4_negative_prompt.legacy_uc ??=
    model.startsWith('nai-diffusion-4-') && !model.startsWith('nai-diffusion-4-5-');
  for (const key of ['width', 'height']) if (edits[key] !== undefined) parameters[key] = edits[key];
  const action = edits.action || 'generate';
  if (!['generate', 'img2img'].includes(action)) throw new Error('生成操作无效');
  if (action === 'img2img') {
    for (const key of ['image', 'strength', 'noise', 'upscaled_enhance'])
      if (edits[key] !== undefined) parameters[key] = edits[key];
    parameters.seed ||= 1;
    parameters.extra_noise_seed = parameters.seed - 1;
    parameters.color_correct = false;
  }
  // Omit absent top-level API options without changing stored metadata or nested captions.
  for (const key of Object.keys(parameters)) if (parameters[key] === null) delete parameters[key];
  return { action, input: prompt, model, parameters };
}

export function validateGenerationRequest(request) {
  const p = request?.parameters;
  if (
    request?.action === 'img2img' &&
    (!/nai-diffusion-(5|4-5)-/.test(request.model) ||
      !p?.image ||
      !Number.isFinite(p.strength) ||
      p.strength < 0.01 ||
      p.strength > 0.99 ||
      !Number.isFinite(p.noise) ||
      p.noise < 0 ||
      p.noise > 0.99)
  )
    throw new Error('底图参数无效');
  const infill = request?.action === 'infill';
  if (infill) throw new Error('novelai-infill-not-admitted');
  const medium = /^nai-diffusion-5-full-medium(?:-inpainting)?$/.test(request?.model);
  if (
    (!infill && !Object.hasOwn(GENERATION_MODELS, request?.model)) ||
    !p ||
    !validParameterNumber('steps', p.steps) ||
    !validParameterNumber('scale', p.scale) ||
    (p.cfg_rescale !== undefined && !validParameterNumber('rescale', p.cfg_rescale)) ||
    (medium && (p.steps !== MEDIUM_FIXED.steps || p.sampler !== MEDIUM_FIXED.sampler))
  ) {
    throw new Error('生成参数无效');
  }
}
