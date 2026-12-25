import JSZip from 'jszip';
import { afterEach, expect, it, vi } from 'vitest';
import { requestNovelAiImageBytes } from '../../../../../packages/model-protocols/src/novelAiImage';
import { prepareNovelAiImageRequest } from '@closure/media-research/imageStudio/novelAiImageRequest';
import { parseNovelAiImageResponse } from '@closure/media-research/imageStudio/novelAiImageResponse';
import {
  applyStudioCommand,
  loadStudioState,
  persistStudioState,
  type StudioStorePorts,
} from '@closure/media-research/imageStudio/store';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
afterEach(() => vi.unstubAllGlobals());

function savedRecipe() {
  let raw: string | null = null;
  const unexpected = () => {
    throw new Error('compiler performed an unrelated effect');
  };
  const studio: StudioStorePorts = {
    novelId: 'novel',
    registryId: 'registered-project',
    assertCurrent() {},
    readState: () => raw,
    writeState(next, expected) {
      expect(raw).toBe(expected);
      raw = next;
    },
    decodeImage: unexpected,
    saveImage: unexpected,
    indexImage: unexpected,
    notify: unexpected,
    assertUseTarget: unexpected,
  };
  const { state } = loadStudioState(studio);
  applyStudioCommand(state, 'workbench.new', {});
  const next = structuredClone(state.workbench);
  next.tabs[0].project!.prompt_structure!.base_prompt_raw = 'A traveller in a blue coat.';
  applyStudioCommand(state, 'workbench.commit', { base: structuredClone(state.workbench), next });
  applyStudioCommand(state, 'work.save', { tabId: state.workbench.activeTabId });
  persistStudioState(studio, state, null);
  return { studio, workVersionId: state.versions[0].id, read: () => raw };
}

it('compiles the actual saved Studio recipe with supplied 1.9.14 logic and one explicit native batch without changing the recipe', async () => {
  const fixture = savedRecipe(),
    before = fixture.read();
  for (const samples of [1, 3]) {
    const request = await prepareNovelAiImageRequest({
      ...fixture,
      modelId: 'nai-diffusion-5-full',
      samples,
      seed: 0,
    });
    expect(request.action).toBe('generate');
    expect(request.input).toContain('A traveller in a blue coat.');
    expect(request.parameters).toMatchObject({
      n_samples: samples,
      seed: 0,
      noise_schedule: 'karras',
      dynamic_thresholding: false,
    });
    expect(request.parameters.v4_prompt).toMatchObject({
      caption: { base_caption: request.input },
      use_coords: false,
    });
    expect(fixture.read()).toBe(before);
  }
});

it('refuses a different configured model missing saved version and unadmitted reference instead of silently dropping required input', async () => {
  const fixture = savedRecipe();
  const input = { ...fixture, modelId: 'nai-diffusion-5-full', samples: 1, seed: 7 };
  await expect(
    prepareNovelAiImageRequest({ ...input, modelId: 'nai-diffusion-4-5-full' }),
  ).rejects.toThrow('differs');
  await expect(prepareNovelAiImageRequest({ ...input, workVersionId: 'missing' })).rejects.toThrow(
    'saved Studio version',
  );
  const { state, raw } = loadStudioState(fixture.studio);
  state.versions[0].project.references = {
    vibes: [],
    precise: [],
    base: {
      id: 'base',
      name: 'original',
      path: 'unadmitted.png',
      thumbnail: '',
      width: 1,
      height: 1,
      strength: 0.5,
      noise: 0,
    },
  };
  persistStudioState(fixture.studio, state, raw);
  await expect(prepareNovelAiImageRequest(input)).rejects.toThrow(
    'reference-preparation-not-admitted',
  );
});

it('retains all three returned samples including equal bytes using the admitted ZIP codec', async () => {
  const zip = new JSZip();
  for (let index = 0; index < 3; index++) zip.file(`image_${index}.png`, png);
  const response = await parseNovelAiImageResponse(
    await zip.generateAsync({ type: 'nodebuffer' }),
    'nai-diffusion-5-full',
    3,
  );
  expect(response.images).toHaveLength(3);
  for (const image of response.images) expect(Buffer.from(image.b64Json!, 'base64')).toEqual(png);
});

it('sends one actual NovelAI protocol request with the compiled batch and feeds every returned PNG into the existing response shape', async () => {
  const recipe = savedRecipe();
  const request = await prepareNovelAiImageRequest({
    ...recipe,
    modelId: 'nai-diffusion-5-full',
    samples: 3,
    seed: 7,
  });
  const zip = new JSZip();
  for (let index = 0; index < 3; index++) zip.file(`image_${index}.png`, png);
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const credential = 'fixture-only-value';
  const send = vi.fn(async (url: string, options: RequestInit) => {
    expect(url).toBe('https://controlled-novelai.invalid/ai/generate-image');
    expect(JSON.parse(String(options.body))).toEqual(request);
    expect(new Headers(options.headers).get('authorization')).toBe(`Bearer ${credential}`);
    expect(new Headers(options.headers).get('accept')).toBe('application/zip');
    return new Response(new Uint8Array(bytes), {
      status: 201,
      headers: { 'content-type': 'application/zip' },
    });
  });
  vi.stubGlobal('fetch', send);
  const result = await requestNovelAiImageBytes(
    {
      keyId: 'fixture-novelai',
      modelId: request.model,
      protocol: 'openai-compatible',
      capability: 'image',
      baseUrl: 'https://controlled-novelai.invalid',
      apiKey: credential,
    },
    request,
    {
      imageAttemptPolicy: 'single-dispatch',
      signal: new AbortController().signal,
      callId: 'controlled-native-attempt',
    },
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    (await parseNovelAiImageResponse(Buffer.from(result), request.model, 3)).images,
  ).toHaveLength(3);
});

it('keeps partial returned samples and accepts the existing single PNG form without scheduling a resend', async () => {
  const zip = new JSZip().file('image_0.png', png).file('image_1.png', png);
  expect(
    (await parseNovelAiImageResponse(await zip.generateAsync({ type: 'nodebuffer' }), 'model', 3))
      .images,
  ).toHaveLength(2);
  expect((await parseNovelAiImageResponse(png, 'model', 1)).images[0].b64Json).toBe(
    png.toString('base64'),
  );
});

it('refuses unsafe ZIP names nonimage results and excess samples before media import', async () => {
  for (const zip of [
    new JSZip().file('../image.png', png),
    new JSZip().file('image.png', 'not PNG'),
    new JSZip().file('image_0.png', png).file('image_1.png', png),
  ]) {
    await expect(
      parseNovelAiImageResponse(await zip.generateAsync({ type: 'nodebuffer' }), 'model', 1),
    ).rejects.toThrow();
  }
});
