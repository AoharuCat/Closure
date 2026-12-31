import { beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  createNovelAiManagedPixels,
  type NovelAiManagedPixels,
  type NovelAiPixelRect,
  type PreparedNovelAiPng,
} from '@closure/media-research/imageStudio/novelAiManagedPixels';
import { resolveTestSharpResources } from './helpers/syntheticSharpResources';

interface TestImage {
  png(): TestImage;
  jpeg(): TestImage;
  raw(): TestImage;
  withMetadata(options: { orientation: number }): TestImage;
  metadata(): Promise<{ width: number; height: number; channels: number }>;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: {
    resolveWithObject: true;
  }): Promise<{ data: Buffer; info: { width: number; height: number; channels: number } }>;
}
type TestSharp = ((
  input: Buffer,
  options?: { raw: { width: number; height: number; channels: number } },
) => TestImage) & { versions: { sharp: string } };
interface OriginalAlgorithms {
  cleanBaseImage(bytes: Buffer): Promise<Buffer>;
  prepareBaseImage(bytes: Buffer, width: number, height: number, model: string): Promise<string>;
  referenceImage(source: string): Promise<Buffer>;
  preciseImage(source: string): Promise<string>;
  prepareInpaintMask(
    mask: string,
    rect: NovelAiPixelRect,
    size: { width: number; height: number },
  ): Promise<{
    bytes: Buffer;
    low: Buffer;
    width: number;
    height: number;
    request: Buffer;
  }>;
  buildInpaint(
    project: unknown,
    bytes: Buffer,
    operation: unknown,
    library: unknown,
    options: unknown,
  ): Promise<{
    request: { parameters: { image: string } };
  }>;
}
let sharp: TestSharp, pixels: NovelAiManagedPixels, original: OriginalAlgorithms | undefined;
let resources: string,
  fileReads = 0;
const uri = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`;
const rect = { x: 0, y: 0, width: 64, height: 64 };
const size = { width: 64, height: 64 };
const solid = (width: number, height: number, rgba: number[]) => {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(rgba, i * 4);
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
};
const decoded = (image: PreparedNovelAiPng) =>
  sharp(image.bytes).raw().toBuffer({ resolveWithObject: true });

beforeAll(async () => {
  resources = resolveTestSharpResources();
  const upstream = process.env.PIXEL_UPSTREAM;
  sharp = createRequire(path.join(resources, 'local-embedding/runtime/package.json'))(
    path.join(resources, 'local-embedding/runtime/node_modules/sharp'),
  ) as TestSharp;
  pixels = createNovelAiManagedPixels(resources);
  if (!upstream || !path.isAbsolute(upstream)) return;
  // Execute the exact bounded original functions, with no imported backend,
  // library, network, or filesystem effect. Inputs take their Buffer/data paths.
  const baseSource = await readFile(path.join(upstream, 'electron/baseImage.js'), 'utf8');
  const vibeSource = await readFile(path.join(upstream, 'electron/vibeLibrary.js'), 'utf8');
  const inpaintSource = await readFile(path.join(upstream, 'electron/inpaint.js'), 'utf8');
  const sharedSource = await readFile(path.join(upstream, 'src/shared/inpaint.ts'), 'utf8');
  const base = baseSource.slice(
    baseSource.indexOf('export async function cleanBaseImage'),
    baseSource.indexOf('export async function storeBaseImage'),
  );
  const vibe = vibeSource.slice(
    vibeSource.indexOf('export async function referenceImage'),
    vibeSource.indexOf('export function createVibeLibrary'),
  );
  const inpaint = inpaintSource.slice(
    inpaintSource.indexOf('export function validateRect'),
    inpaintSource.indexOf('export async function storeInpaintMask'),
  );
  const models = sharedSource.slice(sharedSource.indexOf('export const INPAINT_MODELS'));
  original = runInNewContext(
    `(()=>{${[base, vibe, models, inpaint].join('\n').replaceAll('export ', '')}
    return {cleanBaseImage,prepareBaseImage,referenceImage,preciseImage,prepareInpaintMask,buildInpaint};})()`,
    {
      Buffer,
      sharp,
      structuredClone,
      fs: {
        readFile() {
          fileReads++;
          throw new Error('original path access forbidden');
        },
      },
      PNG: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      invalid(message: string): never {
        throw new Error(message);
      },
      async buildProjectRequest(project: { params: { model: string } }) {
        return { request: { model: project.params.model, parameters: {} } };
      },
    },
  ) as OriginalAlgorithms;
});

describe('managed NovelAI pixel preparation with shipped Sharp', () => {
  it('loads the admitted production resource route and refuses an absent resource root', async () => {
    expect(sharp.versions.sharp).toMatch(/^\d+\.\d+\.\d+$/);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    try {
      Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
      expect(
        (await createNovelAiManagedPixels().referenceImage(await solid(1, 1, [20, 30, 40, 255])))
          .width,
      ).toBe(1);
      Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true });
      expect(() => createNovelAiManagedPixels()).toThrow('novelai-pixel-resources-unavailable');
    } finally {
      if (descriptor) Object.defineProperty(process, 'resourcesPath', descriptor);
      else Reflect.deleteProperty(process, 'resourcesPath');
    }
  });
  it('restores odd nonzero alpha values while retaining zero and original bytes', async () => {
    const raw = Buffer.from([
      15, 25, 35, 0, 40, 50, 60, 126, 70, 80, 90, 254, 100, 110, 120, 1, 130, 140, 150, 128,
    ]);
    const input = await sharp(raw, { raw: { width: 5, height: 1, channels: 4 } })
      .png()
      .toBuffer();
    const before = Buffer.from(input),
      clean = await pixels.cleanBaseImage(input);
    if (original) expect(clean).toEqual(await original.cleanBaseImage(input));
    const result = await sharp(clean).raw().toBuffer();
    expect([3, 7, 11, 15, 19].map((index) => result[index])).toEqual([0, 127, 255, 1, 129]);
    expect(result.subarray(0, 3)).toEqual(raw.subarray(0, 3));
    expect(input).toEqual(before);
  });
  it('applies the original EXIF rotation before preparing the base pixels', async () => {
    const input = await sharp(Buffer.alloc(3 * 2 * 4, 255), {
      raw: { width: 3, height: 2, channels: 4 },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const clean = await pixels.cleanBaseImage(input);
    if (original) expect(clean).toEqual(await original.cleanBaseImage(input));
    expect(await sharp(clean).metadata()).toMatchObject({ width: 2, height: 3, channels: 4 });
  });
  it('uses the original fill kernel and flattens only models before version five', async () => {
    const input = await solid(2, 2, [12, 24, 36, 126]);
    for (const model of ['nai-diffusion-4-5-full', 'nai-diffusion-5-full']) {
      const prepared = await pixels.prepareBaseImage(input, 32, 24, model);
      if (original)
        expect(prepared.b64Json).toBe(await original.prepareBaseImage(input, 32, 24, model));
      expect(prepared).toMatchObject({ width: 32, height: 24, mimeType: 'image/png' });
      expect(Buffer.from(prepared.b64Json, 'base64')).toEqual(prepared.bytes);
      expect((await decoded(prepared)).info.channels).toBe(
        model.startsWith('nai-diffusion-5-') ? 4 : 3,
      );
    }
    const transparent = await solid(1, 1, [12, 24, 36, 0]);
    expect(
      (await decoded(await pixels.prepareBaseImage(transparent, 1, 1, 'nai-diffusion-4-full')))
        .data,
    ).toEqual(Buffer.from([255, 255, 255]));
    expect(
      (await decoded(await pixels.prepareBaseImage(transparent, 1, 1, 'nai-diffusion-5-full')))
        .data[3],
    ).toBe(0);
  });
  it('prepares raw Vibe reference pixels without flattening or invoking encoding or paths', async () => {
    const input = await solid(2, 2, [200, 50, 20, 0]);
    const prepared = await pixels.referenceImage(input);
    if (original) expect(prepared.bytes).toEqual(await original.referenceImage(uri(input)));
    expect((await decoded(prepared)).info.channels).toBe(3);
    expect((await decoded(prepared)).data.subarray(0, 3)).toEqual(Buffer.from([200, 50, 20]));
    expect(fileReads).toBe(0);
  });
  it('selects the three original closest-aspect precise targets and black contain padding', async () => {
    for (const [width, height, targetWidth, targetHeight] of [
      [2, 3, 1024, 1536],
      [3, 2, 1536, 1024],
      [1, 1, 1472, 1472],
    ]) {
      const input = await solid(width, height, [200, 50, 20, 255]);
      const prepared = await pixels.preciseImage(input);
      expect(prepared).toMatchObject({ width: targetWidth, height: targetHeight });
      if (original) expect(prepared.b64Json).toBe(await original.preciseImage(uri(input)));
    }
    const padded = await pixels.preciseImage(await solid(8, 1, [200, 50, 20, 0]));
    const { data, info } = await decoded(padded);
    expect(info.channels).toBe(3);
    expect(data.subarray(0, 3)).toEqual(Buffer.from([0, 0, 0]));
    const center = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 3;
    expect(data.subarray(center, center + 3)).toEqual(Buffer.from([200, 50, 20]));
  });
  it('crops the actual inpaint rectangle with the original base normalization and resize', async () => {
    const raw = Buffer.alloc(128 * 64 * 4);
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 128; x++)
        raw.set(x < 64 ? [200, 0, 0, 254] : [0, 0, 200, 254], (y * 128 + x) * 4);
    const input = await sharp(raw, { raw: { width: 128, height: 64, channels: 4 } })
      .png()
      .toBuffer();
    const crop = { ...rect, x: 64 };
    for (const model of ['nai-diffusion-4-5-full', 'nai-diffusion-5-full']) {
      const prepared = await pixels.prepareInpaintImage(input, crop, size, model);
      if (original) {
        const expected = await original.buildInpaint(
          { metadata: {}, params: { model }, references: {} },
          input,
          { rect: crop },
          undefined,
          { size },
        );
        expect(prepared.b64Json).toBe(expected.request.parameters.image);
      }
      expect((await decoded(prepared)).data.subarray(0, 3)).toEqual(Buffer.from([0, 0, 200]));
    }
  });
  it('thresholds mask alpha on the original nearest low grid before nearest enlargement', async () => {
    const raw = Buffer.alloc(64 * 64 * 4);
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 64; x++) raw.set([40, 80, 160, x < 32 ? 128 : 127], (y * 64 + x) * 4);
    const mask = await sharp(raw, { raw: { width: 64, height: 64, channels: 4 } })
      .png()
      .toBuffer();
    const actual = await pixels.prepareInpaintMask(mask, rect, size);
    expect(actual).toMatchObject({ width: 8, height: 8 });
    expect(actual.bytes).toEqual(mask);
    if (original) {
      const expected = await original.prepareInpaintMask(mask.toString('base64'), rect, size);
      expect(actual.low).toEqual(expected.low);
      expect(actual.request.bytes).toEqual(expected.request);
    }
    expect([...actual.low.subarray(0, 8)]).toEqual([255, 255, 255, 255, 0, 0, 0, 0]);
    const { data, info } = await decoded(actual.request);
    expect(info).toMatchObject({ width: 64, height: 64, channels: 4 });
    expect(data.subarray(0, 4)).toEqual(Buffer.from([255, 255, 255, 255]));
    expect(data.subarray(63 * 4, 64 * 4)).toEqual(Buffer.from([0, 0, 0, 255]));
  });
  it('rejects empty or vanished masks and mismatched source dimensions using original rules', async () => {
    await expect(
      pixels.prepareInpaintMask(await solid(64, 64, [255, 255, 255, 127]), rect, size),
    ).rejects.toThrow('先涂上要重画的地方');
    const raw = Buffer.alloc(64 * 64 * 4);
    raw.set([255, 255, 255, 255], 0);
    const tiny = await sharp(raw, { raw: { width: 64, height: 64, channels: 4 } })
      .png()
      .toBuffer();
    await expect(pixels.prepareInpaintMask(tiny, rect, size)).rejects.toThrow('先涂上要重画的地方');
    await expect(
      pixels.prepareInpaintMask(await solid(32, 64, [255, 255, 255, 255]), rect, size),
    ).rejects.toThrow('遮罩尺寸与重绘范围不一致');
    await expect(pixels.prepareInpaintMask(Buffer.from('not PNG'), rect, size)).rejects.toThrow(
      '遮罩必须是 PNG',
    );
  });
  it('retains original crop and output-size refusal without reading a recipe path', async () => {
    const input = await solid(64, 64, [20, 30, 40, 255]);
    await expect(
      pixels.prepareInpaintImage(input, { ...rect, x: 1 }, size, 'nai-diffusion-5-full'),
    ).rejects.toThrow('重绘范围无效');
    await expect(
      pixels.prepareInpaintImage(input, { ...rect, width: 63 }, size, 'nai-diffusion-5-full'),
    ).rejects.toThrow('重绘范围无效');
    await expect(
      pixels.prepareInpaintImage(input, rect, { width: 2049, height: 64 }, 'nai-diffusion-5-full'),
    ).rejects.toThrow('重绘尺寸超过上限');
    expect(fileReads).toBe(0);
  });
});
