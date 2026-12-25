import { createHash } from 'node:crypto';
import type { Context } from '@earendil-works/pi-ai';
import { z } from 'zod';
import {
  PI_NATIVE_IMAGE_REFERENCE_MIME,
  piNativeImageReferenceEnvelopeSchema,
  piNativeImageReferenceSchema,
  piNativeToolImageOriginSchema,
} from '@closure/shared-contracts';
import type {
  ModelRef,
  PiNativePreparationWitness,
  PiNativeToolImageSet,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';

export interface NativeToolImageCarrierDelivery {
  readonly protocol: string;
  readonly modelRef: ModelRef;
  readonly images: PiNativeToolImageSet;
  readonly projectPath: string;
}
export interface NativeToolImageDeliveryWitness extends NativeToolImageCarrierDelivery {
  readonly kind: 'native-tool-image-delivery';
  readonly status: 'response-completed';
  readonly attemptId: string;
  readonly conversationId: string;
}
const digest = (data: string) =>
  createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex');
const same = (a: unknown, b: unknown) =>
  canonicalJsonHash(a as never) === canonicalJsonHash(b as never);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const imagesSchema = piNativeToolImageOriginSchema.extend({
  sessionId: z.string().min(1),
  references: z.array(piNativeImageReferenceSchema).min(1),
});
const deliverySchema = z.object({
  protocol: z.string().min(1),
  modelRef: z.object({ keyId: z.string().min(1), modelId: z.string().min(1) }),
  projectPath: z.string().min(1),
  images: imagesSchema,
});

/** Actual provider JSON image bytes only. Paths, text and SDK metadata never qualify. */
export function nativeWireImageHashes(raw: string): readonly string[] {
  const hashes: string[] = [];
  const dataURL = (value: unknown) => {
    if (typeof value !== 'string') return;
    const match = /^data:image\/(?:png|jpeg|webp|gif);base64,(.+)$/s.exec(value);
    if (match) hashes.push(digest(match[1]));
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isRecord(value)) return;
    if (value.type === 'image_url' && isRecord(value.image_url)) dataURL(value.image_url.url);
    else if (value.type === 'input_image') dataURL(value.image_url);
    else if (
      value.type === 'image' &&
      isRecord(value.source) &&
      value.source.type === 'base64' &&
      typeof value.source.data === 'string'
    )
      hashes.push(digest(value.source.data));
    else {
      const inline = value.inlineData ?? value.inline_data;
      if (
        isRecord(inline) &&
        typeof inline.data === 'string' &&
        String(inline.mimeType ?? inline.mime_type).startsWith('image/')
      )
        hashes.push(digest(inline.data));
    }
    for (const child of Object.values(value)) if (typeof child === 'object') visit(child);
  };
  visit(JSON.parse(raw));
  return hashes;
}

/** Require the complete prepared image sequence in the actual wire body before
 * attributing any original tool occurrence. A relay text is not a pixel receipt. */
export function nativeToolImageDeliveries(
  original: Context,
  prepared: Context,
  wireHashes: readonly string[],
  target: { protocol: string; keyId: string; modelId: string },
): NativeToolImageCarrierDelivery[] {
  const expected = prepared.messages.flatMap((message) =>
    message.role !== 'assistant' && Array.isArray(message.content)
      ? message.content.flatMap((part) =>
          part.type === 'image' && part.mimeType !== PI_NATIVE_IMAGE_REFERENCE_MIME
            ? [digest(part.data)]
            : [],
        )
      : [],
  );
  if (!expected.length || !same(expected, wireHashes)) return [];
  const deliveries: NativeToolImageCarrierDelivery[] = [];
  original.messages.forEach((message, index) => {
    if (message.role !== 'toolResult') return;
    const next = prepared.messages[index];
    if (next?.role !== 'toolResult' || next.toolCallId !== message.toolCallId) return;
    const pixels = next.content.filter((part) => part.type === 'image');
    const references = message.content.filter((part) => part.type === 'image');
    if (!references.length || references.length !== pixels.length) return;
    const envelopes = references.map((part) =>
      part.mimeType === PI_NATIVE_IMAGE_REFERENCE_MIME
        ? piNativeImageReferenceEnvelopeSchema.parse(JSON.parse(part.data))
        : undefined,
    );
    const first = envelopes[0];
    if (
      !first?.toolOrigin ||
      first.toolOrigin.toolOccurrence.callId !== message.toolCallId ||
      first.toolOrigin.toolOccurrence.toolName !== message.toolName
    )
      return;
    if (
      envelopes.some(
        (envelope, i) =>
          !envelope?.toolOrigin ||
          envelope.projectPath !== first.projectPath ||
          envelope.parentBusinessId !== first.parentBusinessId ||
          !same(envelope.toolOrigin, first.toolOrigin) ||
          digest(pixels[i].data) !== envelope.reference.sha256,
      )
    )
      return;
    deliveries.push({
      projectPath: first.projectPath,
      protocol: target.protocol,
      modelRef: { keyId: target.keyId, modelId: target.modelId },
      images: {
        sessionId: first.parentBusinessId,
        ...first.toolOrigin,
        references: envelopes.map((envelope) => envelope!.reference),
      },
    });
  });
  return deliveries;
}

/** Called only by the admitted physical carrier after a successful reply. */
export function recordNativeToolImageDeliveriesInTx(
  tx: BetterSqliteTransactionContext,
  witness: PiNativePreparationWitness,
  deliveries: readonly NativeToolImageCarrierDelivery[],
): void {
  const attempt = tx.getSync<{
    status: string;
    conversation_id: string;
    task_id: string;
    outcome_json: string;
  }>(
    'SELECT status,conversation_id,task_id,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
    witness.attemptId,
  );
  if (
    !attempt ||
    attempt.status !== 'dispatching' ||
    attempt.conversation_id !== witness.conversationId ||
    attempt.task_id !== witness.taskId
  ) {
    throw new Error('native-tool-image-delivery-attempt-mismatch');
  }
  const qualified = deliveries.map((delivery) => {
    const parsed = deliverySchema.parse(delivery);
    const maps = tx.allSync<{ conversation_id: string }>(
      'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=?',
      witness.projectPath,
      parsed.images.sessionId,
    );
    if (
      parsed.projectPath !== witness.projectPath ||
      maps.length !== 1 ||
      maps[0].conversation_id !== witness.conversationId
    )
      throw new Error('native-tool-image-delivery-parent-mismatch');
    return parsed;
  });
  const outcome: unknown = JSON.parse(attempt.outcome_json);
  if (!isRecord(outcome)) throw new Error('native-tool-image-delivery-outcome-invalid');
  if (outcome.toolImageDeliveries !== undefined && !same(outcome.toolImageDeliveries, qualified))
    throw new Error('native-tool-image-delivery-conflict');
  tx.runSync(
    'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
    JSON.stringify({ ...outcome, toolImageDeliveries: qualified }),
    witness.attemptId,
  );
}

/** Read existing settled facts only; no model JSON, preparation or capture can mint one. */
export function readNativeToolImageDeliveryInTx(
  tx: BetterSqliteTransactionContext,
  input: { projectPath: string; images: PiNativeToolImageSet },
): NativeToolImageDeliveryWitness | undefined {
  const images = imagesSchema.parse(input.images);
  const maps = tx.allSync<{ conversation_id: string }>(
    'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=?',
    input.projectPath,
    images.sessionId,
  );
  if (maps.length !== 1) return undefined;
  const conversationId = maps[0].conversation_id;
  const attempts = tx.allSync<{ attempt_id: string; outcome_json: string }>(
    "SELECT attempt_id,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND status='settled' AND json_type(outcome_json,'$.toolImageDeliveries')='array' ORDER BY settled_at_ms DESC",
    conversationId,
  );
  for (const attempt of attempts) {
    const stored = z
      .object({ toolImageDeliveries: z.array(deliverySchema) })
      .parse(JSON.parse(attempt.outcome_json));
    const delivery = stored.toolImageDeliveries.find(
      (item) => item.projectPath === input.projectPath && same(item.images, images),
    );
    if (delivery)
      return Object.freeze({
        ...delivery,
        kind: 'native-tool-image-delivery',
        status: 'response-completed',
        attemptId: attempt.attempt_id,
        conversationId,
      });
  }
  return undefined;
}
