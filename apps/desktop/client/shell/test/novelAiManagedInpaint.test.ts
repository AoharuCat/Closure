import { beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  prepareNovelAiManagedInpaint,
  compositeNovelAiManagedInpaint,
  type NovelAiInpaintBaseRequest,
} from '@closure/media-research/imageStudio/novelAiManagedInpaint';
import type { NovelAiPixelRect, NovelAiPixelSize } from '@closure/media-research/imageStudio/novelAiManagedPixels';
import { resolveTestSharpResources } from './helpers/syntheticSharpResources';

interface TestPipeline {
  png(): TestPipeline;
  raw(): TestPipeline;
  ensureAlpha(): TestPipeline;
  metadata(): Promise<NovelAiPixelSize & { channels: number }>;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: {
    resolveWithObject: true;
  }): Promise<{ data: Buffer; info: NovelAiPixelSize & { channels: number } }>;
}
type TestSharp = ((
  input: Buffer,
  options?: { raw: NovelAiPixelSize & { channels: number } },
) => TestPipeline) & { versions: { sharp: string } };
interface Original {
  buildInpaint(
    project: {
      metadata: NovelAiPixelSize;
      compiled: NovelAiInpaintBaseRequest;
      references: unknown;
    },
    source: Buffer,
    operation: { rect: NovelAiPixelRect; strength?: number; fullSize?: boolean },
    library: undefined,
    options: { size?: NovelAiPixelSize; mask: string },
  ): Promise<{
    request: {
      action: 'infill';
      model: string;
      input: string;
      parameters: Record<string, unknown>;
    };
    width: number;
    height: number;
    ignored: string[];
  }>;
  compositeInpaint(
    source: Buffer,
    generated: Buffer,
    operation: { rect: NovelAiPixelRect; generated: NovelAiPixelSize & { model: string } },
    mask: string,
  ): Promise<Buffer>;
}
let sharp: TestSharp, original: Original | undefined, resources: string;
let clearedReferences: unknown;
const rect = { x: 0, y: 0, width: 64, height: 64 };
const size = { width: 64, height: 64 };
const fullModel = 'nai-diffusion-5-full';
function request(model = fullModel): NovelAiInpaintBaseRequest {
  return {
    action: 'generate',
    model,
    input: 'A traveller beside a lantern.',
    parameters: {
      width: 256,
      height: 128,
      seed: 12345,
      n_samples: 2,
      steps: 28,
      straight_alpha: true,
      tag_hint_transparent_background: true,
      v4_prompt: {
        caption: {
          base_caption: 'A traveller',
          char_captions: [
            {
              centers: [
                { x: 0.5, y: 0.5 },
                { x: 0, y: 1 },
              ],
            },
          ],
        },
        use_coords: true,
      },
      v4_negative_prompt: {
        caption: { base_caption: 'lettering', char_captions: [{ centers: [{ x: 1, y: 0 }] }] },
      },
    },
  };
}
const solid = (width: number, height: number, rgba: number[]) => {
  const data = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index++) data.set(rgba, index * 4);
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
};
const decoded = (bytes: Buffer) =>
  sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
async function baseline(
  base: NovelAiInpaintBaseRequest,
  source: Buffer,
  mask: Buffer,
  crop = rect,
  options: { size?: NovelAiPixelSize; strength?: number; fullSize?: boolean } = {},
) {
  return original!.buildInpaint(
    {
      metadata: { width: 256, height: 128 },
      compiled: base,
      references: { vibes: [{}], precise: [{}], base: {} },
    },
    source,
    { rect: crop, strength: options.strength, fullSize: options.fullSize },
    undefined,
    { mask: mask.toString('base64'), ...(options.size ? { size: options.size } : {}) },
  );
}
// A valid source text chunk, not metadata injected into the helper or decoder.
function withComment(png: Buffer, comment: string) {
  const type = Buffer.from('tEXt'),
    body = Buffer.from('Comment\0' + comment);
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([type, body])) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const chunk = Buffer.alloc(body.length + 12);
  chunk.writeUInt32BE(body.length, 0);
  type.copy(chunk, 4);
  body.copy(chunk, 8);
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 8);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

beforeAll(async () => {
  resources = resolveTestSharpResources();
  const upstream = process.env.PIXEL_UPSTREAM;
  sharp = createRequire(path.join(resources, 'local-embedding/runtime/package.json'))(
    path.join(resources, 'local-embedding/runtime/node_modules/sharp'),
  ) as TestSharp;
  if (!upstream || !path.isAbsolute(upstream)) return;
  const source = await readFile(path.join(upstream, 'electron/inpaint.js'), 'utf8');
  const base = await readFile(path.join(upstream, 'electron/baseImage.js'), 'utf8');
  const shared = await readFile(path.join(upstream, 'src/shared/inpaint.ts'), 'utf8');
  const algorithms = [
    base.slice(
      base.indexOf('export async function cleanBaseImage'),
      base.indexOf('export async function prepareBaseImage'),
    ),
    shared
      .slice(
        shared.indexOf('export function inpaintSize'),
        shared.indexOf('export function autoInpaintRect'),
      )
      .replaceAll(': number', ''),
    shared.slice(shared.indexOf('export const INPAINT_MODELS')),
    source.slice(
      source.indexOf('export function validateRect'),
      source.indexOf('export async function storeInpaintMask'),
    ),
    source.slice(source.indexOf('// A finite box blur')),
  ]
    .join('\n')
    .replaceAll('export ', '');
  original = runInNewContext(`(()=>{${algorithms};return {buildInpaint,compositeInpaint};})()`, {
    Buffer,
    sharp,
    structuredClone,
    PNG: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    invalid(message: string): never {
      throw new Error(message);
    },
    // Only the external source-file read is replaced by the already supplied bytes.
    // No path is accepted; all original mask/resize/blur/composite code executes.
    fs: {
      async readFile(bytes: unknown) {
        if (!Buffer.isBuffer(bytes)) throw new Error('original path read forbidden');
        return Buffer.from(bytes);
      },
    },
    // The API consumes an already compiled Main base request. This fixture is the
    // external compiler boundary, not a claim of running the original compiler.
    async buildProjectRequest(project: {
      compiled: NovelAiInpaintBaseRequest;
      metadata: NovelAiPixelSize;
      references: unknown;
    }) {
      clearedReferences = project.references;
      const request = structuredClone(project.compiled);
      Object.assign(request.parameters, project.metadata);
      return { request };
    },
  }) as Original;
});

describe('managed NovelAI inpaint request and returned-crop bytes', () => {
  it('prepares a full-image infill request with actual crop and mask pixels and retains bounded sample count', async () => {
    expect(sharp.versions.sharp).toMatch(/^\d+\.\d+\.\d+$/);
    const source = await solid(64, 64, [20, 40, 60, 254]),
      mask = await solid(64, 64, [0, 0, 0, 255]);
    const base = request(),
      before = structuredClone(base);
    const actual = await prepareNovelAiManagedInpaint(
      { request: base, source, mask, rect, fullSize: true },
      resources,
    );
    if (original) {
      const expected = await baseline(base, source, mask, rect, { fullSize: true });
      expect(actual.request).toEqual(expected.request);
      expect(clearedReferences).toEqual({ vibes: [], precise: [], base: null });
    }
    expect(actual).toMatchObject({
      source: size,
      rect,
      generated: { model: 'nai-diffusion-5-full-inpainting', ...size },
    });
    expect(actual.request.parameters).toMatchObject({
      n_samples: 2,
      seed: 12345,
      image_format: 'png',
      add_original_image: false,
      straight_alpha: true,
    });
    expect(
      (
        await decoded(Buffer.from(actual.request.parameters.image as string, 'base64'))
      ).data.subarray(0, 4),
    ).toEqual(Buffer.from([20, 40, 60, 255]));
    expect(base).toEqual(before);
  });
  it('matches the original crop strength pre5 flatten and both character-center transforms', async () => {
    const source = await solid(256, 128, [20, 40, 60, 0]),
      mask = await solid(64, 64, [90, 10, 40, 128]);
    const crop = { ...rect, x: 64, y: 32 },
      output = { width: 128, height: 64 },
      base = request('nai-diffusion-4-5-full');
    const actual = await prepareNovelAiManagedInpaint(
      { request: base, source, mask, rect: crop, size: output, strength: 0.6 },
      resources,
    );
    if (original)
      expect(actual.request).toEqual(
        (await baseline(base, source, mask, crop, { size: output, strength: 0.6 })).request,
      );
    expect(actual.request.parameters).toMatchObject({
      width: 128,
      height: 64,
      img2img: { strength: 0.6, color_correct: true },
      v4_prompt: {
        caption: {
          char_captions: [
            {
              centers: [
                { x: 1, y: 0.5 },
                { x: 0, y: 1 },
              ],
            },
          ],
        },
      },
      v4_negative_prompt: { caption: { char_captions: [{ centers: [{ x: 1, y: 0 }] }] } },
    });
    expect(actual.request.parameters).not.toHaveProperty('straight_alpha');
    expect(actual.request.parameters).not.toHaveProperty('tag_hint_transparent_background');
    expect(
      (
        await decoded(Buffer.from(actual.request.parameters.image as string, 'base64'))
      ).data.subarray(0, 4),
    ).toEqual(Buffer.from([255, 255, 255, 255]));
  });
  it('uses the actual shared default sizing and exact curated model mapping', async () => {
    const source = await solid(64, 64, [20, 40, 60, 255]),
      mask = await solid(64, 64, [0, 0, 0, 255]),
      base = request('nai-diffusion-5-curated');
    const actual = await prepareNovelAiManagedInpaint(
      { request: base, source, mask, rect },
      resources,
    );
    expect(actual.generated).toEqual({
      model: 'nai-diffusion-4-5-curated-inpainting',
      width: 1024,
      height: 1024,
    });
    if (original) expect(actual.request).toEqual((await baseline(base, source, mask)).request);
    expect(actual.request.parameters).not.toHaveProperty('straight_alpha');
  });
  it('clears ignored compiled references and prior img2img operands without changing the supplied recipe', async () => {
    const source = await solid(64, 64, [20, 40, 60, 255]),
      mask = await solid(64, 64, [0, 0, 0, 255]);
    const base = { ...request(), action: 'img2img' as const };
    Object.assign(base.parameters, {
      reference_image_multiple: ['old-vibe'],
      reference_strength_multiple: [1],
      director_reference_images: ['old-precise'],
      image: 'old-base',
      mask: 'old-mask',
      strength: 0.4,
      noise: 0.2,
      extra_noise_seed: 12344,
      color_correct: false,
      upscaled_enhance: true,
      img2img: { strength: 0.5 },
    });
    const before = structuredClone(base);
    const actual = await prepareNovelAiManagedInpaint(
      { request: base, source, mask, rect, size },
      resources,
    );
    for (const key of [
      'reference_image_multiple',
      'reference_strength_multiple',
      'director_reference_images',
      'strength',
      'noise',
      'extra_noise_seed',
      'color_correct',
      'upscaled_enhance',
      'img2img',
    ])
      expect(actual.request.parameters).not.toHaveProperty(key);
    expect(actual.request.parameters.image).not.toBe('old-base');
    expect(actual.request.parameters.mask).not.toBe('old-mask');
    expect(actual.request).toMatchObject({
      action: 'infill',
      input: base.input,
      parameters: { seed: 12345, n_samples: 2 },
    });
    expect(base).toEqual(before);
  });
  it('composites a full-image result with exact original RGBA blending and source metadata', async () => {
    const source = withComment(await solid(64, 64, [20, 40, 60, 126]), 'original-source-comment');
    const generated = withComment(
      await solid(64, 64, [200, 100, 50, 128]),
      'provider-crop-comment',
    );
    const mask = await solid(64, 64, [0, 0, 0, 255]),
      generatedSize = { model: 'nai-diffusion-5-full-inpainting', ...size };
    const sourceBefore = Buffer.from(source),
      generatedBefore = Buffer.from(generated);
    const actual = await compositeNovelAiManagedInpaint(
      { source, generated, mask, rect, generatedSize },
      resources,
    );
    if (original)
      expect(actual.bytes).toEqual(
        await original.compositeInpaint(
          source,
          generated,
          { rect, generated: generatedSize },
          mask.toString('base64'),
        ),
      );
    expect(actual).toMatchObject({ mimeType: 'image/png', ...size });
    expect((await decoded(actual.bytes)).data.subarray(0, 4)).toEqual(
      Buffer.from([200, 100, 50, 128]),
    );
    expect(actual.bytes.includes(Buffer.from('original-source-comment'))).toBe(true);
    expect(actual.bytes.includes(Buffer.from('provider-crop-comment'))).toBe(false);
    expect(source).toEqual(sourceBefore);
    expect(generated).toEqual(generatedBefore);
  });
  it('matches the actual feathered crop composite and preserves zero-weight pixels outside the crop and selection', async () => {
    const source = await solid(256, 256, [20, 40, 60, 126]),
      generated = await solid(256, 256, [200, 100, 50, 250]);
    const crop = { x: 64, y: 64, width: 128, height: 128 },
      generatedSize = { model: 'nai-diffusion-4-5-full-inpainting', width: 256, height: 256 };
    const raw = Buffer.alloc(128 * 128 * 4);
    for (let y = 62; y < 66; y++)
      for (let x = 62; x < 66; x++) raw.set([0, 0, 0, 255], (y * 128 + x) * 4);
    const mask = await sharp(raw, { raw: { width: 128, height: 128, channels: 4 } })
      .png()
      .toBuffer();
    const actual = await compositeNovelAiManagedInpaint(
      { source, generated, mask, rect: crop, generatedSize },
      resources,
    );
    if (original)
      expect(actual.bytes).toEqual(
        await original.compositeInpaint(
          source,
          generated,
          { rect: crop, generated: generatedSize },
          mask.toString('base64'),
        ),
      );
    const pixels = (await decoded(actual.bytes)).data;
    expect(actual).toMatchObject({ width: 256, height: 256 });
    expect(pixels.subarray(0, 4)).toEqual(Buffer.from([20, 40, 60, 126]));
    const corner = (64 * 256 + 64) * 4,
      center = (128 * 256 + 128) * 4;
    expect(pixels.subarray(corner, corner + 4)).toEqual(Buffer.from([20, 40, 60, 126]));
    expect(pixels[center]).toBeGreaterThan(20);
    expect(pixels[center]).toBeLessThan(200);
  });
  it('refuses non-PNG and mismatched actual generated crop dimensions before composition', async () => {
    const source = await solid(64, 64, [20, 40, 60, 255]),
      mask = await solid(64, 64, [0, 0, 0, 255]);
    const base = {
      source,
      mask,
      rect,
      generatedSize: { model: 'nai-diffusion-5-full-inpainting', ...size },
    };
    await expect(
      compositeNovelAiManagedInpaint({ ...base, generated: Buffer.from('not-png') }, resources),
    ).rejects.toThrow('重绘结果不是 PNG');
    await expect(
      compositeNovelAiManagedInpaint(
        { ...base, generated: await solid(128, 64, [1, 2, 3, 255]) },
        resources,
      ),
    ).rejects.toThrow('重绘结果尺寸不匹配');
  });
  it('refuses unsupported models and invalid strength rectangle or output size', async () => {
    const source = await solid(64, 64, [20, 40, 60, 255]),
      mask = await solid(64, 64, [0, 0, 0, 255]);
    const base = { request: request(), source, mask, rect, size };
    await expect(
      prepareNovelAiManagedInpaint({ ...base, request: request('unknown-model') }, resources),
    ).rejects.toThrow('这个模型不能局部重绘');
    await expect(prepareNovelAiManagedInpaint({ ...base, strength: 0 }, resources)).rejects.toThrow(
      '重绘强度无效',
    );
    await expect(
      prepareNovelAiManagedInpaint({ ...base, rect: { ...rect, x: 1 } }, resources),
    ).rejects.toThrow('重绘范围无效');
    await expect(
      prepareNovelAiManagedInpaint({ ...base, size: { width: 2049, height: 64 } }, resources),
    ).rejects.toThrow('重绘尺寸超过上限');
  });
});
