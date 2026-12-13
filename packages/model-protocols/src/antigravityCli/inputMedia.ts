import { createHash, randomUUID } from 'node:crypto';
import type { CliGenerationMessage } from '@closure/shared-contracts';

export const AGY_INPUT_IMAGE_TOOL_NAME = 'closure_input_images';
export const AGY_INPUT_IMAGE_MAX_COUNT = 8;
export const AGY_INPUT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export interface AgyInputImageDescriptor {
  readonly id: string;
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly slot: 'content' | 'parts';
  readonly mimeType: string;
  readonly sha256: string;
  readonly byteLength: number;
}
export interface AgyInputImage extends AgyInputImageDescriptor {
  readonly data: string;
}
export interface AgyImageContent {
  readonly type: 'image';
  readonly mimeType: string;
  readonly data: string;
}

/** Invocation-local input delivery limits; native authority is rechecked by the injected gate. */
export function createAgyInputImageLease(
  images: readonly AgyInputImage[],
  token: string,
  signal: AbortSignal,
  beforeRelease: () => Promise<void>,
) {
  const index = new Map(images.map((image) => [image.id, { ...image }]));
  const deliveries = new Map<string, number>();
  const reservations = new Map<string, number>();
  let revoked = false;
  const assertActive = () => {
    if (revoked || signal.aborted) throw new DOMException('Input images revoked', 'AbortError');
  };
  return {
    revoke() {
      revoked = true;
      index.clear();
    },
    complete() {
      return images.every((image) => (deliveries.get(image.id) ?? 0) > 0);
    },
    async read(args: unknown): Promise<readonly AgyImageContent[]> {
      assertActive();
      if (args === null || typeof args !== 'object' || Array.isArray(args))
        throw new Error('cli-native-image-control-invalid');
      const request = args as Record<string, unknown>;
      if (
        Object.keys(request).some((key) => key !== 'token' && key !== 'imageIds') ||
        request.token !== token ||
        !Array.isArray(request.imageIds) ||
        request.imageIds.length === 0 ||
        request.imageIds.length > AGY_INPUT_IMAGE_MAX_COUNT ||
        new Set(request.imageIds).size !== request.imageIds.length ||
        request.imageIds.some((id) => typeof id !== 'string' || !index.has(id))
      )
        throw new Error('cli-native-image-control-outside-input');
      const selected = request.imageIds as string[];
      if (selected.some((id) => (reservations.get(id) ?? 0) >= 2))
        throw new Error('cli-native-image-delivery-limit');
      for (const id of selected) reservations.set(id, (reservations.get(id) ?? 0) + 1);
      await beforeRelease();
      assertActive();
      for (const id of selected) deliveries.set(id, (deliveries.get(id) ?? 0) + 1);
      return selected.map((id) => {
        const image = index.get(id)!;
        return { type: 'image', mimeType: image.mimeType, data: image.data };
      });
    },
  };
}

/** Only prepared native parts are accepted; no path, URL or arbitrary read surface. */
export function prepareAgyInputImages(
  messages: readonly CliGenerationMessage[],
): readonly AgyInputImage[] {
  const images: AgyInputImage[] = [];
  let total = 0;
  const add = (
    data: string,
    mimeType: string,
    messageIndex: number,
    partIndex: number,
    slot: 'content' | 'parts',
  ) => {
    if (
      !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType) ||
      !data ||
      data.length > Math.ceil(AGY_INPUT_IMAGE_MAX_BYTES / 3) * 4 ||
      data.length % 4 !== 0 ||
      /[^A-Za-z0-9+/=]/.test(data)
    )
      throw new Error('cli-native-image-payload-invalid');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data) throw new Error('cli-native-image-payload-invalid');
    total += bytes.length;
    if (images.length >= AGY_INPUT_IMAGE_MAX_COUNT || total > AGY_INPUT_IMAGE_MAX_BYTES)
      throw new Error('cli-native-image-input-limit');
    images.push({
      id: randomUUID(),
      data,
      mimeType,
      messageIndex,
      partIndex,
      slot,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.length,
    });
  };
  messages.forEach((message, messageIndex) => {
    if (Array.isArray(message.content))
      message.content.forEach((part, partIndex) => {
        if (part.type === 'image')
          add(part.image.b64Json, part.image.mimeType, messageIndex, partIndex, 'content');
      });
    message.parts?.forEach((part, partIndex) => {
      if (part.type === 'image') add(part.data, part.mimeType, messageIndex, partIndex, 'parts');
    });
  });
  return images;
}

export function projectAgyImageHistory(
  messages: readonly CliGenerationMessage[],
  images: readonly AgyInputImageDescriptor[],
): unknown[] {
  return messages.map((message, messageIndex) => {
    const descriptor = (slot: 'content' | 'parts', partIndex: number) => {
      const image = images.find(
        (entry) =>
          entry.messageIndex === messageIndex &&
          entry.partIndex === partIndex &&
          entry.slot === slot,
      );
      if (!image) throw new Error('cli-native-image-index-missing');
      return {
        type: 'image',
        image: {
          inputImageId: image.id,
          mimeType: image.mimeType,
          sha256: image.sha256,
          byteLength: image.byteLength,
        },
      };
    };
    return {
      ...message,
      ...(Array.isArray(message.content)
        ? {
            content: message.content.map((part, index) =>
              part.type === 'image' ? descriptor('content', index) : part,
            ),
          }
        : {}),
      ...(message.parts
        ? {
            parts: message.parts.map((part, index) =>
              part.type === 'image' ? descriptor('parts', index) : part,
            ),
          }
        : {}),
    };
  });
}
