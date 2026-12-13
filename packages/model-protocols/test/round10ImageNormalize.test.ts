import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageGenerationResponse, ResolvedModel } from '@closure/shared-contracts';
import { DEFAULT_MAX_IMAGE_BYTES, normalizeImageResponse } from '../src/imageNormalize';
import { generateImage } from '../src/nonTextGeneration';
import { ProtocolHttpError } from '../src/errors';

const ORIGINAL_FETCH = globalThis.fetch;

function buildResponse(images: Array<Record<string, string | undefined>>): ImageGenerationResponse {
  return {
    model: 'dall-e-3',
    images: images as ImageGenerationResponse['images'],
  };
}

function makeModel(): ResolvedModel {
  return {
    keyId: 'k-img',
    modelId: 'gpt-image-1',
    protocol: 'openai-compatible',
    capability: 'image',
    apiKey: 'sk-test',
    baseUrl: 'https://api.example.test/v1',
  };
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('Round 10 P1-1 — imageNormalize SSRF, streaming size cap & abort propagation', () => {
  it('exposes a 50 MiB default maxImageBytes ceiling', () => {
    expect(DEFAULT_MAX_IMAGE_BYTES).toBe(50 * 1024 * 1024);
  });

  it('rejects non-http/https schemes even when custom imageFetch is provided', async () => {
    const customFetch = vi.fn<typeof fetch>();
    for (const badUrl of [
      'file:///etc/passwd',
      'data:image/png;base64,iVBORw0KGgo=',
      'ftp://example.test/img.png',
      'javascript:alert(1)',
    ]) {
      await expect(
        normalizeImageResponse(buildResponse([{ url: badUrl }]), { imageFetch: customFetch }),
      ).rejects.toMatchObject({ name: 'ProtocolHttpError', status: 400 });
    }
    expect(customFetch).not.toHaveBeenCalled();
  });

  it('allows loopback, LAN, and local-suffix http(s) URLs on default fetch without private-IP blocking', async () => {
    const imgBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response(imgBytes, { status: 200 }));
    globalThis.fetch = fetchSpy;

    const allowedUrls = [
      'http://localhost:8188/view?filename=out.png',
      'http://127.0.0.1:7860/file.png',
      'http://[::1]:8188/out.png',
      'http://192.168.1.10/comfy.png',
      'https://comfy.local/out.png',
    ];

    for (const url of allowedUrls) {
      const res = await normalizeImageResponse(buildResponse([{ url }]));
      expect(res.images[0].b64Json).toBe(Buffer.from(imgBytes).toString('base64'));
    }
    expect(fetchSpy).toHaveBeenCalledTimes(allowedUrls.length);
  });

  it('passes redirect: "error" on default fetch and fails fast without retry on redirect error', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe('error');
      throw new TypeError('fetch failed', { cause: new TypeError('unexpected redirect') });
    });
    globalThis.fetch = fetchSpy;

    await expect(
      normalizeImageResponse(buildResponse([{ url: 'https://cdn.example.test/img.png' }])),
    ).rejects.toMatchObject({ name: 'ProtocolHttpError', status: 403 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects and cancels response stream when Content-Length exceeds maxImageBytes', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(32));
      },
      cancel() {
        cancelled = true;
      },
    });
    const customFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-length': '1024' },
        }),
    );

    await expect(
      normalizeImageResponse(buildResponse([{ url: 'https://cdn.example.test/huge.png' }]), {
        imageFetch: customFetch,
        maxImageBytes: 128,
      }),
    ).rejects.toMatchObject({ name: 'ProtocolHttpError', status: 413 });
    expect(cancelled).toBe(true);
    expect(customFetch).toHaveBeenCalledTimes(1);
  });

  it('streams chunks and immediately cancels when body exceeds maxImageBytes without Content-Length', async () => {
    let cancelled = false;
    let chunksPulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(64).fill(chunksPulled));
      },
      cancel() {
        cancelled = true;
      },
    });
    const customFetch = vi.fn<typeof fetch>(async () => new Response(stream, { status: 200 }));

    await expect(
      normalizeImageResponse(buildResponse([{ url: 'https://cdn.example.test/stream.png' }]), {
        imageFetch: customFetch,
        maxImageBytes: 100,
      }),
    ).rejects.toMatchObject({ name: 'ProtocolHttpError', status: 413 });
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(3);
    expect(customFetch).toHaveBeenCalledTimes(1);
  });

  it('reads multi-chunk stream within maxImageBytes and encodes exact base64', async () => {
    const chunkA = Uint8Array.from([1, 2, 3, 4]);
    const chunkB = Uint8Array.from([5, 6, 7, 8]);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunkA);
        controller.enqueue(chunkB);
        controller.close();
      },
    });
    const customFetch = vi.fn<typeof fetch>(async () => new Response(stream, { status: 200 }));

    const result = await normalizeImageResponse(
      buildResponse([{ url: 'https://cdn.example.test/ok.png' }]),
      { imageFetch: customFetch, maxImageBytes: 16 },
    );
    expect(result.images[0].b64Json).toBe(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString('base64'));
  });

  it('aborts immediately when signal is already aborted or aborts during retry backoff / mid-stream', async () => {
    // 1. Pre-aborted signal never invokes fetch
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('cancelled-before-start', 'AbortError'));
    const neverFetch = vi.fn<typeof fetch>();
    await expect(
      normalizeImageResponse(buildResponse([{ url: 'https://cdn.example.test/a.png' }]), {
        imageFetch: neverFetch,
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(neverFetch).not.toHaveBeenCalled();

    // 2. Abort during retry backoff after HTTP 502 stops immediately before attempt #3
    // (unified 7-step schedule starts with 0ms immediate retry, then 3_000ms backoff)
    const retryController = new AbortController();
    let attempts = 0;
    const retryFetch = vi.fn<typeof fetch>(async () => {
      attempts += 1;
      if (attempts === 2) {
        setTimeout(() => retryController.abort(new DOMException('user-stop', 'AbortError')), 15);
      }
      return new Response('bad gateway', { status: 502 });
    });
    const startedAt = Date.now();
    await expect(
      normalizeImageResponse(buildResponse([{ url: 'https://cdn.example.test/b.png' }]), {
        imageFetch: retryFetch,
        signal: retryController.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(attempts).toBe(2);
    expect(Date.now() - startedAt).toBeLessThan(500);

    // 3. Mid-stream abort cancels the stream and rejects
    const streamController = new AbortController();
    let streamCancelled = false;
    const hangingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        setTimeout(
          () => streamController.abort(new DOMException('mid-stream-stop', 'AbortError')),
          15,
        );
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const streamFetch = vi.fn<typeof fetch>(
      async () => new Response(hangingStream, { status: 200 }),
    );
    await expect(
      normalizeImageResponse(buildResponse([{ url: 'https://cdn.example.test/c.png' }]), {
        imageFetch: streamFetch,
        signal: streamController.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(streamCancelled).toBe(true);
  });

  it('threads imageFetch, signal, and maxImageBytes through generateImage (prompt + edit)', async () => {
    const imgBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
    const apiFetch = vi.fn<typeof fetch>(async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/images/generations') || urlStr.endsWith('/images/edits')) {
        return new Response(
          JSON.stringify({ data: [{ url: 'https://cdn.example.test/generated.png' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected global fetch to ${urlStr}`);
    });
    globalThis.fetch = apiFetch;

    const imageFetch = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://cdn.example.test/generated.png');
      expect(init?.signal).toBeDefined();
      return new Response(imgBytes, { status: 200 });
    });

    const controller = new AbortController();
    const res1 = await generateImage(
      makeModel(),
      { model: 'gpt-image-1', prompt: 'sunset', n: 1 },
      { signal: controller.signal, imageFetch, maxImageBytes: 32 },
    );
    expect(res1.images[0].b64Json).toBe(Buffer.from(imgBytes).toString('base64'));
    expect(imageFetch).toHaveBeenCalledTimes(1);

    // Edit flow with oversized response triggers 413 via maxImageBytes
    const oversizedImageFetch = vi.fn<typeof fetch>(
      async () => new Response(new Uint8Array(64), { status: 200 }),
    );
    await expect(
      generateImage(
        makeModel(),
        {
          model: 'gpt-image-1',
          prompt: 'add moon',
          image: { b64Json: Buffer.from(imgBytes).toString('base64'), mimeType: 'image/png' },
        },
        { signal: controller.signal, imageFetch: oversizedImageFetch, maxImageBytes: 16 },
      ),
    ).rejects.toBeInstanceOf(ProtocolHttpError);
    expect(oversizedImageFetch).toHaveBeenCalledTimes(1);
  });
});
