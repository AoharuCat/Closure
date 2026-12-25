// Byte/request adaptation of NovelAIPromptStudio1.9.14 (GPL-3.0-only),
// commit2d6b5660d54340ab1c91a29071b7d965bf116989 electron/inpaint.js.
import { inpaintSize, INPAINT_MODELS } from '@closure/novelai-core/inpaint';
import {
  createNovelAiManagedPixels,
  loadNovelAiPixelEngine,
  type NovelAiPixelEngine,
  type NovelAiPixelRect,
  type NovelAiPixelSize,
} from './novelAiManagedPixels';

export interface NovelAiInpaintBaseRequest {
  readonly action: 'generate' | 'img2img';
  readonly model: string;
  readonly input: string;
  readonly parameters: Record<string, unknown>;
}
export interface PreparedNovelAiManagedInpaint {
  readonly request: {
    action: 'infill';
    model: string;
    input: string;
    parameters: Record<string, unknown>;
  };
  readonly rect: NovelAiPixelRect;
  readonly generated: NovelAiPixelSize & { readonly model: string };
  readonly source: NovelAiPixelSize;
}
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const defaultResources = () =>
  (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
function loadSharp(resourcesPath: string | undefined): NovelAiPixelEngine {
  return loadNovelAiPixelEngine(resourcesPath);
}
function bytes(input: Uint8Array): Buffer {
  if (input.byteLength > 100 * 1024 * 1024) throw new Error('参考图过大');
  return Buffer.from(input);
}
function validateRect(rect: NovelAiPixelRect, source: NovelAiPixelSize): void {
  if (
    !['x', 'y', 'width', 'height'].every((key) =>
      Number.isSafeInteger(rect[key as keyof NovelAiPixelRect]),
    ) ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.width < 64 ||
    rect.height < 64 ||
    rect.x + rect.width > source.width ||
    rect.y + rect.height > source.height
  )
    throw new Error('重绘范围无效');
}
function validateSize(size: NovelAiPixelSize): void {
  if (![size.width, size.height].every((value) => Number.isSafeInteger(value) && value > 0))
    throw new Error('尺寸无效');
  if (size.width > 2048 || size.height > 2048 || size.width * size.height > 1536 * 2048)
    throw new Error('重绘尺寸超过上限');
}

/** Main provides already-qualified managed bytes and the actual compiled base
 * prompt request. Native authority/cancel/counts and raw provider receipts stay Main-owned. */
export async function prepareNovelAiManagedInpaint(
  input: {
    request: NovelAiInpaintBaseRequest;
    source: Uint8Array;
    mask: Uint8Array;
    rect: NovelAiPixelRect;
    strength?: number;
    fullSize?: boolean;
    size?: NovelAiPixelSize;
  },
  resourcesPath = defaultResources(),
): Promise<PreparedNovelAiManagedInpaint> {
  const sourceBytes = bytes(input.source),
    maskBytes = bytes(input.mask),
    rect = { ...input.rect };
  const request = structuredClone(input.request),
    strength = input.strength ?? 1;
  const size = input.size
    ? { ...input.size }
    : inpaintSize(rect.width, rect.height, input.fullSize);
  if (!Number.isFinite(strength) || strength < 0.01 || strength > 1)
    throw new Error('重绘强度无效');
  validateSize(size);
  if (!Object.hasOwn(INPAINT_MODELS, request.model)) throw new Error('这个模型不能局部重绘');
  const model = INPAINT_MODELS[request.model as keyof typeof INPAINT_MODELS];
  const sharp = loadSharp(resourcesPath),
    pixels = createNovelAiManagedPixels(resourcesPath);
  const metadata = await sharp(sourceBytes).metadata(),
    source = { width: metadata.width, height: metadata.height };
  validateRect(rect, source);
  const parameters = request.parameters;
  // Upstream clears references before recompiling a generate request. Remove
  // those compiled operands and prior img2img-only fields at this request seam.
  for (const key of Object.keys(parameters))
    if (
      key.startsWith('reference_') ||
      key.startsWith('director_reference_') ||
      [
        'image',
        'mask',
        'strength',
        'noise',
        'upscaled_enhance',
        'extra_noise_seed',
        'color_correct',
        'img2img',
      ].includes(key)
    )
      delete parameters[key];
  Object.assign(parameters, size, { image_format: 'png', add_original_image: false });
  if (!model.startsWith('nai-diffusion-5-')) {
    delete parameters.straight_alpha;
    delete parameters.tag_hint_transparent_background;
  }
  if (strength !== 1) parameters.img2img = { strength, color_correct: true };
  for (const key of ['v4_prompt', 'v4_negative_prompt']) {
    const caption = parameters[key] as
      | { caption?: { char_captions?: { centers: { x: number; y: number }[] }[] } }
      | undefined;
    for (const character of caption?.caption?.char_captions ?? [])
      character.centers = character.centers.map((center) => ({
        x: Math.max(0, Math.min(1, (center.x * source.width - rect.x) / rect.width)),
        y: Math.max(0, Math.min(1, (center.y * source.height - rect.y) / rect.height)),
      }));
  }
  parameters.image = (await pixels.prepareInpaintImage(sourceBytes, rect, size, model)).b64Json;
  parameters.mask = (await pixels.prepareInpaintMask(maskBytes, rect, size)).request.b64Json;
  return {
    request: { action: 'infill', model, input: request.input, parameters },
    rect,
    generated: { model, ...size },
    source,
  };
}

// Original finite two-pass box blur: retain exact zero weights outside selection.
function blur(
  input: ArrayLike<number>,
  width: number,
  height: number,
  radius: number,
): Float64Array {
  let data = Float64Array.from(input);
  for (const horizontal of [true, false]) {
    const output = new Float64Array(data.length);
    const length = horizontal ? width : height,
      lines = horizontal ? height : width;
    const at = (line: number, index: number) =>
      horizontal ? line * width + index : index * width + line;
    for (let line = 0; line < lines; line++) {
      let sum = 0;
      for (let index = -radius; index <= radius; index++)
        sum += data[at(line, Math.max(0, Math.min(length - 1, index)))];
      for (let index = 0; index < length; index++) {
        output[at(line, index)] = sum / (2 * radius + 1);
        sum +=
          data[at(line, Math.min(length - 1, index + radius + 1))] -
          data[at(line, Math.max(0, index - radius))];
      }
    }
    data = output;
  }
  return data;
}

/** Local full-source derivative from a real returned crop. It is not a provider
 * artifact receipt. Original source PNG text chunks remain the metadata source. */
export async function compositeNovelAiManagedInpaint(
  input: {
    source: Uint8Array;
    generated: Uint8Array;
    mask: Uint8Array;
    rect: NovelAiPixelRect;
    generatedSize: NovelAiPixelSize & { readonly model: string };
  },
  resourcesPath = defaultResources(),
): Promise<{ bytes: Buffer; mimeType: 'image/png'; width: number; height: number }> {
  const sourceBytes = bytes(input.source),
    generated = bytes(input.generated),
    mask = bytes(input.mask);
  const rect = { ...input.rect },
    size = { ...input.generatedSize };
  validateSize(size);
  if (!generated.subarray(0, 8).equals(PNG)) throw new Error('重绘结果不是 PNG');
  const sharp = loadSharp(resourcesPath),
    pixels = createNovelAiManagedPixels(resourcesPath);
  const metadata = await sharp(generated).metadata();
  if (metadata.width !== size.width || metadata.height !== size.height)
    throw new Error('重绘结果尺寸不匹配');
  const original = await sharp(sourceBytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  validateRect(rect, original.info);
  const prepared = await pixels.prepareInpaintMask(mask, rect, size);
  const expanded = Buffer.alloc(prepared.low.length);
  for (let y = 0; y < prepared.height; y++)
    for (let x = 0; x < prepared.width; x++) {
      let selected = false;
      for (let dy = -4; dy <= 4 && !selected; dy++)
        for (let dx = -4; dx <= 4; dx++) {
          const xx = x + dx,
            yy = y + dy;
          if (
            xx >= 0 &&
            yy >= 0 &&
            xx < prepared.width &&
            yy < prepared.height &&
            prepared.low[yy * prepared.width + xx]
          ) {
            selected = true;
            break;
          }
        }
      expanded[y * prepared.width + x] = selected ? 255 : 0;
    }
  const large = await sharp(expanded, {
    raw: { width: prepared.width, height: prepared.height, channels: 1 },
  })
    .resize(size.width, size.height, { fit: 'fill', kernel: 'nearest' })
    .greyscale()
    .raw()
    .toBuffer();
  const feather = blur(blur(large, size.width, size.height, 20), size.width, size.height, 20);
  const weights = await sharp(Buffer.from(feather.map((value) => Math.round(value))), {
    raw: { width: size.width, height: size.height, channels: 1 },
  })
    .resize(rect.width, rect.height, { fit: 'fill', kernel: 'linear' })
    .greyscale()
    .raw()
    .toBuffer();
  const patch = await sharp(generated)
    .ensureAlpha()
    .resize(rect.width, rect.height, { fit: 'fill', kernel: 'lanczos3' })
    .raw()
    .toBuffer();
  for (let y = 0; y < rect.height; y++)
    for (let x = 0; x < rect.width; x++) {
      const pixel = y * rect.width + x,
        weight = weights[pixel] / 255;
      if (!weight) continue;
      const offset = ((y + rect.y) * original.info.width + x + rect.x) * 4;
      for (let channel = 0; channel < 4; channel++)
        original.data[offset + channel] = Math.round(
          original.data[offset + channel] * (1 - weight) + patch[pixel * 4 + channel] * weight,
        );
    }
  const output = await sharp(original.data, { raw: original.info }).png().toBuffer();
  const texts: Buffer[] = [];
  if (sourceBytes.subarray(0, 8).equals(PNG))
    for (let offset = 8; offset + 12 <= sourceBytes.length; ) {
      const length = sourceBytes.readUInt32BE(offset);
      if (offset + length + 12 > sourceBytes.length) throw new Error('源图 PNG 数据损坏');
      if (['tEXt', 'zTXt', 'iTXt'].includes(sourceBytes.toString('ascii', offset + 4, offset + 8)))
        texts.push(sourceBytes.subarray(offset, offset + length + 12));
      offset += length + 12;
    }
  return {
    bytes: Buffer.concat([output.subarray(0, -12), ...texts, output.subarray(-12)]),
    mimeType: 'image/png',
    width: original.info.width,
    height: original.info.height,
  };
}
