import { describe, expect, it } from 'vitest';
import {
  createAgyInputImageLease,
  prepareAgyInputImages,
  projectAgyImageHistory,
  AGY_INPUT_IMAGE_MAX_BYTES,
} from '../src/antigravityCli/inputMedia';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const messages = [
  {
    role: 'user' as const,
    content: [
      { type: 'text' as const, text: 'Describe' },
      { type: 'image' as const, image: { b64Json: png, mimeType: 'image/png' } },
    ],
  },
];
describe('AGY original input image lease', () => {
  it('keeps native image bytes separate from JSON history and preserves their source positions', () => {
    const images = prepareAgyInputImages(messages);
    expect(images[0]).toMatchObject({
      data: png,
      mimeType: 'image/png',
      messageIndex: 0,
      partIndex: 1,
      slot: 'content',
    });
    expect(images[0].byteLength).toBe(Buffer.from(png, 'base64').length);
    const history = JSON.stringify(projectAgyImageHistory(messages, images));
    expect(history).not.toContain(png);
    expect(history).toContain(images[0].sha256);
    expect(history).toContain(images[0].id);
  });
  it('rejects malformed bytes, unknown MIME and excessive image count/total bytes', () => {
    expect(() =>
      prepareAgyInputImages([
        {
          role: 'tool',
          toolCallId: 'x',
          content: '',
          parts: [{ type: 'image', data: '/private/image.png', mimeType: 'image/png' }],
        },
      ]),
    ).toThrow('payload-invalid');
    expect(() =>
      prepareAgyInputImages([
        {
          role: 'tool',
          toolCallId: 'x',
          content: '',
          parts: [{ type: 'image', data: png, mimeType: 'text/plain' }],
        },
      ]),
    ).toThrow('payload-invalid');
    expect(() => prepareAgyInputImages(Array(9).fill(messages[0]))).toThrow('input-limit');
    const large = Buffer.alloc(AGY_INPUT_IMAGE_MAX_BYTES).toString('base64');
    expect(() =>
      prepareAgyInputImages([
        {
          role: 'tool',
          toolCallId: 'x',
          content: '',
          parts: [
            { type: 'image', data: large, mimeType: 'image/png' },
            { type: 'image', data: png, mimeType: 'image/png' },
          ],
        },
      ]),
    ).toThrow('input-limit');
  });
  it('rejects foreign token/index/path requests and caps each image at two deliveries', async () => {
    const images = prepareAgyInputImages(messages);
    let gates = 0;
    const lease = createAgyInputImageLease(
      images,
      'private-token',
      new AbortController().signal,
      async () => {
        gates++;
      },
    );
    for (const args of [
      { token: 'foreign', imageIds: [images[0].id] },
      { token: 'private-token', imageIds: ['other-session-index'] },
      { token: 'private-token', imageIds: [images[0].id], path: '/private/image.png' },
      { token: 'private-token', imageIds: [images[0].id, images[0].id] },
    ]) {
      await expect(lease.read(args)).rejects.toThrow('outside-input');
    }
    expect(gates).toBe(0);
    expect(await lease.read({ token: 'private-token', imageIds: [images[0].id] })).toEqual([
      { type: 'image', mimeType: 'image/png', data: png },
    ]);
    await lease.read({ token: 'private-token', imageIds: [images[0].id] });
    await expect(lease.read({ token: 'private-token', imageIds: [images[0].id] })).rejects.toThrow(
      'delivery-limit',
    );
    expect(gates).toBe(2);
    expect(lease.complete()).toBe(true);
  });
  it.each(['cancel', 'revoke'])(
    'releases zero image bytes after %s during the native source gate',
    async (kind) => {
      const images = prepareAgyInputImages(messages),
        controller = new AbortController();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lease = createAgyInputImageLease(
        images,
        'private-token',
        controller.signal,
        () => gate,
      );
      const pending = lease.read({ token: 'private-token', imageIds: [images[0].id] });
      const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      if (kind === 'cancel') controller.abort();
      else lease.revoke();
      release();
      await rejected;
      expect(lease.complete()).toBe(false);
      await expect(
        lease.read({ token: 'private-token', imageIds: [images[0].id] }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    },
  );
});
