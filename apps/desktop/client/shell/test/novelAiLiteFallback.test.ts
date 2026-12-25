import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createNovelAiManagedPixels,
  loadNovelAiPixelEngine,
} from '@closure/media-research/imageStudio/novelAiManagedPixels';
import {
  compositeNovelAiManagedInpaint,
  prepareNovelAiManagedInpaint,
  type NovelAiInpaintBaseRequest,
} from '@closure/media-research/imageStudio/novelAiManagedInpaint';

const tempDirs: string[] = [];
function makeLiteResourcesDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-lite-resources-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('NovelAI managed pixels & inpaint Lite fallback (without packaged Sharp)', () => {
  it('gracefully prepares base, reference, precise, and inpaint images/masks when local-embedding/runtime/node_modules/sharp is absent', async () => {
    const liteResources = makeLiteResourcesDir();
    const engine = loadNovelAiPixelEngine(liteResources);
    const pixels = createNovelAiManagedPixels(liteResources);

    const makeSolidPng = async (
      width: number,
      height: number,
      rgba: [number, number, number, number],
    ) => {
      const raw = Buffer.alloc(width * height * 4);
      for (let i = 0; i < width * height; i++) raw.set(rgba, i * 4);
      return engine(raw, { raw: { width, height, channels: 4 } })
        .png()
        .toBuffer();
    };

    const source = await makeSolidPng(64, 64, [20, 40, 60, 254]);
    const mask = await makeSolidPng(64, 64, [255, 255, 255, 255]);
    const rect = { x: 0, y: 0, width: 64, height: 64 };
    const size = { width: 64, height: 64 };

    const clean = await pixels.cleanBaseImage(source);
    const decodedClean = await engine(clean)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(decodedClean.info).toEqual({ width: 64, height: 64, channels: 4 });
    expect([...decodedClean.data.subarray(0, 4)]).toEqual([20, 40, 60, 255]);

    const ref = await pixels.referenceImage(source);
    expect(ref.width).toBe(64);
    expect(ref.height).toBe(64);
    expect(ref.mimeType).toBe('image/png');

    const precise = await pixels.preciseImage(source);
    expect(precise).toMatchObject({ width: 1472, height: 1472, mimeType: 'image/png' });

    const baseRequest: NovelAiInpaintBaseRequest = {
      action: 'generate',
      model: 'nai-diffusion-5-full',
      input: 'A lantern on stone steps.',
      parameters: {
        width: 64,
        height: 64,
        seed: 42,
        n_samples: 1,
        steps: 28,
        straight_alpha: true,
      },
    };

    const prepared = await prepareNovelAiManagedInpaint(
      { request: baseRequest, source, mask, rect, fullSize: true },
      liteResources,
    );
    expect(prepared.request.action).toBe('infill');
    expect(prepared.generated).toEqual({
      model: 'nai-diffusion-5-full-inpainting',
      width: 64,
      height: 64,
    });
    expect(typeof prepared.request.parameters.image).toBe('string');
    expect(typeof prepared.request.parameters.mask).toBe('string');

    const generated = await makeSolidPng(64, 64, [200, 100, 50, 255]);
    const composited = await compositeNovelAiManagedInpaint(
      {
        source,
        generated,
        mask,
        rect,
        generatedSize: { model: 'nai-diffusion-5-full-inpainting', ...size },
      },
      liteResources,
    );
    expect(composited.mimeType).toBe('image/png');
    expect(composited.width).toBe(64);
    expect(composited.height).toBe(64);
    const compositedRgba = await engine(composited.bytes).ensureAlpha().raw().toBuffer();
    expect([...compositedRgba.subarray(0, 4)]).toEqual([200, 100, 50, 255]);
  });
});
