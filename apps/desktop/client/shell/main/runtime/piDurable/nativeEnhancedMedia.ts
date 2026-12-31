import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  DecisionInput,
  DecisionRequest,
  DecisionResult,
  GenerationPart,
} from '@closure/shared-contracts';
import {
  PI_NATIVE_IMAGE_REFERENCE_MIME,
  piNativeImageReferenceEnvelopeSchema,
} from '@closure/shared-contracts';
import { readImageAssetFile } from '../../fs/imageAssetSource';
import { prepareOriginalVisionImage, sniffImageFormat } from '@closure/media-research/research/imageSniff';
import { nativeDecisionIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';
import { encodeNativeImageReference } from '@closure/pi-runtime-host/runtime/piDurable/nativeGenerationTransport';
import { nativeContentRatingQuestions } from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingRubric';
import type { FrozenDecisionSelection, NativeEnhancedCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { NativeDecisionExecutionError } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp';
import type { NativeEnhancedClassificationPolicy } from './nativeEnhancedClassification';
import type {
  LocalLlamaDecisionRuntime,
  LocalLlamaRegistration,
} from '@closure/pi-runtime-host/model/localLlama/owner';

export interface NativeEnhancedMedia {
  readonly text: string;
  readonly images: readonly {
    readonly locator: string;
    readonly sha256: string;
    readonly input: Extract<DecisionInput, { type: 'image' }>;
  }[];
  /** Actual author input bytes, kept private with the original operation. */
  readonly texts?: readonly {
    readonly locator: string;
    readonly sha256: string;
    readonly input: Extract<DecisionInput, { type: 'text' }>;
  }[];
  readonly generationParts: readonly GenerationPart[];
  assertCurrent(): void;
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** Only actual structured native intake parts are decoded. JSON inside user text
 * never becomes a reference or permission to read another file. */
export function prepareNativeEnhancedMedia(input: {
  projectPath: string;
  sessionId: string;
  original: string;
}): NativeEnhancedMedia {
  const frozen = JSON.parse(input.original) as {
    systemPrompt?: unknown;
    content?: unknown;
    history?: unknown;
  };
  const images: NativeEnhancedMedia['images'][number][] = [];
  const authorTexts: { locator: string; text: string }[] = [];
  const checks: (() => void)[] = [];
  const projectRoot = path.resolve(input.projectPath);
  function content(value: unknown, locator: string): unknown {
    if (typeof value === 'string') {
      if (value.trim()) authorTexts.push({ locator, text: value });
      return value;
    }
    if (!Array.isArray(value)) throw new Error('native-enhanced-original-content-invalid');
    return value.map((part, index) => {
      if (!part || typeof part !== 'object')
        throw new Error('native-enhanced-original-part-invalid');
      if (part.type === 'text' && typeof part.text === 'string') {
        if (part.text.trim()) authorTexts.push({ locator: `${locator}/${index}`, text: part.text });
        return { type: 'text', text: part.text };
      }
      const original =
        part.type === 'image-reference'
          ? encodeNativeImageReference(part, input.projectPath, input.sessionId)
          : part;
      if (original.type !== 'image') throw new Error('native-enhanced-original-part-unsupported');
      let b64 = original.image?.b64Json ?? original.data,
        mime = original.image?.mimeType ?? original.mimeType;
      if (typeof b64 !== 'string' || typeof mime !== 'string')
        throw new Error('native-enhanced-original-part-unsupported');
      if (mime === PI_NATIVE_IMAGE_REFERENCE_MIME) {
        const envelope = piNativeImageReferenceEnvelopeSchema.parse(JSON.parse(b64));
        if (
          path.resolve(envelope.projectPath) !== projectRoot ||
          envelope.parentBusinessId !== input.sessionId
        )
          throw new Error('native-enhanced-image-original-binding-mismatch');
        const reference = envelope.reference;
        const relative = path.isAbsolute(reference.path)
          ? path.relative(projectRoot, reference.path)
          : reference.path;
        const read = () => {
          const found = readImageAssetFile(projectRoot, relative);
          if (
            found.identity.sha256 !== reference.sha256.toLowerCase() ||
            (reference.expectedBytes !== undefined &&
              found.bytes.length !== reference.expectedBytes)
          )
            throw new Error('native-enhanced-image-source-changed');
          return found;
        };
        const found = read(),
          format = sniffImageFormat(found.bytes);
        if (!format) throw new Error('native-enhanced-image-format-unsupported');
        b64 = found.bytes.toString('base64');
        mime = `image/${format}`;
        checks.push(() => {
          if (read().identity.fingerprint !== found.identity.fingerprint)
            throw new Error('native-enhanced-image-source-changed');
        });
      }
      const prepared = prepareOriginalVisionImage(b64, mime);
      if (!prepared.ok) throw new Error(prepared.reason);
      const image = { b64Json: prepared.buffer.toString('base64'), mimeType: prepared.mimeType };
      const identity = { locator: `${locator}/${index}`, sha256: sha(prepared.buffer) };
      images.push({ ...identity, input: { type: 'image', image } });
      return { type: 'image', ...identity, mimeType: image.mimeType };
    });
  }
  const projected = {
    systemPrompt: frozen.systemPrompt ?? '',
    content: content(frozen.content, 'content'),
    history: Array.isArray(frozen.history)
      ? frozen.history.map((message, index) => {
          if (message?.role === 'user')
            return { ...message, content: content(message.content, `history/${index}/content`) };
          return message;
        })
      : [],
  };
  const wholeAuthorText = JSON.stringify(authorTexts);
  return {
    text: JSON.stringify(projected),
    images,
    texts: authorTexts.length
      ? [
          {
            locator: 'original-author-text',
            sha256: sha(Buffer.from(wholeAuthorText, 'utf8')),
            input: { type: 'text', text: wholeAuthorText },
          },
        ]
      : [],
    generationParts: images.map((image) => image.input),
    assertCurrent() {
      for (const check of checks) check();
    },
  };
}

/** Original-input media observations are private goal evidence, never SourceRefs
 * or candidate observations. They are persisted in the existing goal checkpoint. */
export interface NativeEnhancedInputMediaRating {
  readonly id: string;
  readonly bindingSha256: string;
  readonly sex: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
  readonly violence: 'V0' | 'V1' | 'V2' | 'V3';
}
export const nativeEnhancedMediaRatingBinding = (input: unknown) => nativeDecisionIdentity(input);

function resolveClassifierImageSupport(
  selection: FrozenDecisionSelection,
  options: {
    readonly supportsImageInput?: boolean;
    readonly localRuntime?: LocalLlamaDecisionRuntime;
    readonly localRegistration?: LocalLlamaRegistration;
  },
): boolean {
  if (options.supportsImageInput !== undefined) return options.supportsImageInput;
  if (selection.connection.backend === 'llama-systemone') {
    const reg =
      options.localRegistration ??
      (
        options.localRuntime as
          | {
              getRegistration?: () => LocalLlamaRegistration | undefined;
              lifecycle?: { residency?: { registration?: LocalLlamaRegistration } };
            }
          | undefined
      )?.getRegistration?.() ??
      (
        options.localRuntime as
          | {
              lifecycle?: { residency?: { registration?: LocalLlamaRegistration } };
            }
          | undefined
      )?.lifecycle?.residency?.registration;
    const mimes = reg?.llama.imageMimeTypes;
    return Array.isArray(mimes) && mimes.length > 0;
  }
  return true;
}

function expandTextInputsWithChunkPolicy(
  texts: readonly {
    readonly locator: string;
    readonly sha256: string;
    readonly input: Extract<DecisionInput, { type: 'text' }>;
  }[],
  policy:
    | Pick<
        NativeEnhancedClassificationPolicy,
        'contextAdmission' | 'chunkCharacters' | 'contextCharacters'
      >
    | undefined,
): {
  readonly locator: string;
  readonly sha256: string;
  readonly input: Extract<DecisionInput, { type: 'text' }>;
}[] {
  if (
    !policy ||
    policy.contextAdmission === 'server-validated-whole-request' ||
    !policy.chunkCharacters ||
    policy.chunkCharacters < 4
  ) {
    return [...texts];
  }
  const chunkSize = policy.chunkCharacters;
  const overlap = Math.min(Math.max(0, policy.contextCharacters ?? 0), Math.floor(chunkSize / 4));
  const step = Math.max(1, chunkSize - overlap);
  const out: {
    readonly locator: string;
    readonly sha256: string;
    readonly input: Extract<DecisionInput, { type: 'text' }>;
  }[] = [];
  for (const item of texts) {
    const full = item.input.text;
    if (full.length <= chunkSize) {
      out.push(item);
      continue;
    }
    let chunkIndex = 0;
    for (let start = 0; start < full.length; start += step) {
      const end = Math.min(full.length, start + chunkSize);
      const slice = full.slice(start, end);
      out.push({
        locator: `${item.locator}#chunk:${chunkIndex++}:${start}:${end}`,
        sha256: sha(Buffer.from(slice, 'utf8')),
        input: { type: 'text', text: slice },
      });
      if (end >= full.length) break;
    }
  }
  return out;
}

export async function classifyNativeEnhancedInputMedia(options: {
  readonly state: NativeEnhancedGoalState;
  readonly media: NativeEnhancedMedia;
  readonly capture: NativeEnhancedCapture;
  readonly originalSha256: string;
  readonly cancelGeneration: number;
  readonly policyIdentity?: string;
  readonly policy?: Pick<
    NativeEnhancedClassificationPolicy,
    'contextAdmission' | 'chunkCharacters' | 'contextCharacters'
  >;
  readonly supportsImageInput?: boolean;
  readonly localRuntime?: LocalLlamaDecisionRuntime;
  readonly localRegistration?: LocalLlamaRegistration;
  readonly assertCurrent: () => Promise<void>;
  readonly executeDecision: (request: DecisionRequest) => Promise<DecisionResult>;
}): Promise<{
  effective: boolean;
  pending: boolean;
  references: NativeEnhancedGoalState['classificationReferences'];
}> {
  const { state, media, capture } = options;
  const automatic = capture.config.sexAuto.enabled || capture.config.violenceAuto.enabled;
  const rawTexts = media.texts ?? [];
  if (!automatic || (!media.images.length && !rawTexts.length))
    return { effective: state.effective, pending: false, references: [] };
  const selection = capture.classifier;
  if (!selection || !options.policyIdentity)
    return { effective: state.effective, pending: true, references: [] };
  const canClassifyImages = resolveClassifierImageSupport(selection, options);
  const skippedUnsupportedImages = media.images.length > 0 && !canClassifyImages;
  const chunkedTexts = expandTextInputsWithChunkPolicy(rawTexts, options.policy);
  const inputs = [...(canClassifyImages ? media.images : []), ...chunkedTexts];
  let effective = state.effective;
  const references: NativeEnhancedGoalState['classificationReferences'] = [];
  for (const image of inputs) {
    await options.assertCurrent();
    media.assertCurrent();
    const bindingSha256 = nativeEnhancedMediaRatingBinding({
      goal: state.ref,
      originalSha256: options.originalSha256,
      cancelGeneration: options.cancelGeneration,
      image: { locator: image.locator, sha256: image.sha256 },
      selection,
      policy: options.policyIdentity,
      adapterVersion: 'closure-original-input-media-v2',
    });
    let rating = state.originalMediaRatings?.find((item) => item.bindingSha256 === bindingSha256);
    const cache = rating ? 'hit' : 'miss';
    if (!rating) {
      let result: DecisionResult;
      try {
        result = await options.executeDecision({
          requestId: `original-media-${bindingSha256}`,
          model: selection.modelRef,
          backend: selection.connection.backend,
          purpose: 'content-rating',
          rubricVersion: capture.config.rubricVersion,
          adapterVersion: 'closure-original-input-media-v2',
          input: [image.input],
          questions: nativeContentRatingQuestions(capture.config.rubricVersion),
        });
      } catch (cause) {
        if (cause instanceof NativeDecisionExecutionError && cause.code === 'http-status-400')
          return { effective, pending: true, references };
        throw cause;
      }
      await options.assertCurrent();
      media.assertCurrent();
      const sex = result.answers.find((answer) => answer.id === 'sex'),
        violence = result.answers.find((answer) => answer.id === 'violence');
      if (
        sex?.type !== 'choice' ||
        violence?.type !== 'choice' ||
        !['S0', 'S1', 'S2', 'S3', 'S4'].includes(sex.value) ||
        !['V0', 'V1', 'V2', 'V3'].includes(violence.value)
      )
        throw new Error('native-enhanced-input-media-classification-incomplete');
      rating = {
        id: `original-media:${bindingSha256}`,
        bindingSha256,
        sex: sex.value as NativeEnhancedInputMediaRating['sex'],
        violence: violence.value as NativeEnhancedInputMediaRating['violence'],
      };
      state.originalMediaRatings = [...(state.originalMediaRatings ?? []), rating];
    }
    references.push({ observationId: rating.id, cache });
    effective ||=
      (capture.config.sexAuto.enabled &&
        Number(rating.sex.slice(1)) >= Number(capture.config.sexAuto.threshold.slice(1))) ||
      (capture.config.violenceAuto.enabled &&
        Number(rating.violence.slice(1)) >= Number(capture.config.violenceAuto.threshold.slice(1)));
  }
  return { effective, pending: skippedUnsupportedImages && !effective, references };
}
