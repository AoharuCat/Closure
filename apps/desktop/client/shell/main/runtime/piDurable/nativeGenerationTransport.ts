import type { ImageContent } from '@earendil-works/pi-ai';
import {
  PI_NATIVE_IMAGE_REFERENCE_MIME,
  piNativeImageReferenceEnvelopeSchema,
} from '@closure/shared-contracts';
import type {
  GenerationPart,
  PiNativeImageReferencePart,
  PiNativeToolImageSet,
} from '@closure/shared-contracts';

const MAX_REFERENCE_LENGTH = 16_384;

export function encodeNativeImageReference(
  reference: PiNativeImageReferencePart,
  projectPath: string,
  parentBusinessId: string,
  toolOrigin?: Pick<PiNativeToolImageSet, 'originalRequestId' | 'toolOccurrence'>,
): ImageContent {
  const data = JSON.stringify(
    piNativeImageReferenceEnvelopeSchema.parse({
      version: 1,
      reference,
      projectPath,
      parentBusinessId,
      ...(toolOrigin ? { toolOrigin } : {}),
    }),
  );
  if (data.length > MAX_REFERENCE_LENGTH) throw new Error('native image: reference-too-large');
  return { type: 'image', data, mimeType: PI_NATIVE_IMAGE_REFERENCE_MIME };
}

/** This reserved MIME is an explicit native reference envelope, never decoded image bytes. */
export function imageContentToGenerationPart(part: ImageContent): GenerationPart {
  if (part.mimeType !== PI_NATIVE_IMAGE_REFERENCE_MIME)
    return { type: 'image', image: { b64Json: part.data, mimeType: part.mimeType } };
  if (part.data.length > MAX_REFERENCE_LENGTH) throw new Error('native image: reference-too-large');
  const envelope = piNativeImageReferenceEnvelopeSchema.parse(JSON.parse(part.data));
  return {
    type: 'image',
    image: {
      path: envelope.reference.path,
      b64hash: envelope.reference.sha256,
      projectPath: envelope.projectPath,
      nativeParentBusinessId: envelope.parentBusinessId,
      ...(envelope.reference.expectedBytes !== undefined
        ? { expectedBytes: envelope.reference.expectedBytes }
        : {}),
    },
  } as unknown as GenerationPart;
}
