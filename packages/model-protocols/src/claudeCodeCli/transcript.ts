import type {
  CliTurnInput,
  CliGenerationMessage,
  ThinkingControl,
} from '@closure/shared-contracts';
import { ProtocolCapabilityError, ProtocolSchemaError } from '../errors';

export type ClaudeInputBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: {
        type: 'base64';
        media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
        data: string;
      };
    };
export type ClaudeInputImage = Extract<ClaudeInputBlock, { type: 'image' }>;
export interface ClaudeImageOrigin {
  readonly messageIndex: number;
  readonly role: 'user' | 'tool';
  readonly partIndex: number;
  readonly toolCallId?: string;
}
const INPUT_IMAGE_BYTES_LIMIT = 8 * 1024 * 1024;
const INPUT_IMAGE_BASE64_LIMIT = Math.ceil(INPUT_IMAGE_BYTES_LIMIT / 3) * 4;
function imageBlock(
  image: { b64Json: string; mimeType: string },
  budget: { remaining: number; userCount: number },
  userImage: boolean,
): ClaudeInputBlock {
  if (userImage && ++budget.userCount > 8)
    throw new ProtocolSchemaError('claude-cli-image-count-limit-exceeded');
  const data = image.b64Json;
  if (
    !data.length ||
    data.length > INPUT_IMAGE_BASE64_LIMIT ||
    data.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(data)
  )
    throw new ProtocolSchemaError('claude-cli-invalid-image');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw new ProtocolSchemaError('claude-cli-invalid-image');
  if (bytes.length > budget.remaining)
    throw new ProtocolSchemaError('claude-cli-image-bytes-limit-exceeded');
  const media_type = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? 'image/png'
    : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      ? 'image/jpeg'
      : /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))
        ? 'image/gif'
        : bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
            bytes.subarray(8, 12).toString('ascii') === 'WEBP'
          ? 'image/webp'
          : undefined;
  if (!media_type) throw new ProtocolSchemaError('claude-cli-unsupported-image');
  if (image.mimeType !== media_type)
    throw new ProtocolSchemaError('claude-cli-image-mime-mismatch');
  budget.remaining -= bytes.length;
  return { type: 'image', source: { type: 'base64', media_type, data } };
}

/** Exact ordered native bytes as inert historical data; never replay past tool calls. */
export function composeClaudeInput(
  messages: readonly CliGenerationMessage[],
  observeImage?: (image: ClaudeInputImage, origin: ClaudeImageOrigin) => void,
): ClaudeInputBlock[] {
  const latest = messages.at(-1);
  if (!latest || latest.role !== 'user')
    throw new ProtocolSchemaError('claude-cli-native-input-missing');
  const history = messages.slice(0, -1);
  const blocks: ClaudeInputBlock[] = [];
  const imageBudget = { remaining: INPUT_IMAGE_BYTES_LIMIT, userCount: 0 };
  const image = (
    value: { b64Json: string; mimeType: string },
    origin: ClaudeImageOrigin,
  ): ClaudeInputBlock => {
    const block = imageBlock(value, imageBudget, origin.role === 'user') as ClaudeInputImage;
    observeImage?.(block, origin);
    return block;
  };
  if (history.length) {
    const images: { reference: string; block: ClaudeInputBlock }[] = [];
    const described = history.map((message, index) => {
      if (message.role === 'user' && Array.isArray(message.content))
        return {
          ...message,
          content: message.content.map((part, partIndex) => {
            if (part.type !== 'image') return part;
            const reference = `history:${index}:user-image:${partIndex}`;
            images.push({
              reference,
              block: image(part.image, { messageIndex: index, role: 'user', partIndex }),
            });
            return { type: 'image', image: { reference, mimeType: part.image.mimeType } };
          }),
        };
      if (message.role === 'tool' && message.parts)
        return {
          ...message,
          parts: message.parts.map((part, partIndex) => {
            if (part.type !== 'image') return part;
            const reference = `history:${index}:tool-image:${partIndex}`;
            images.push({
              reference,
              block: image(
                { b64Json: part.data, mimeType: part.mimeType },
                { messageIndex: index, role: 'tool', partIndex, toolCallId: message.toolCallId },
              ),
            });
            return { type: 'image', reference, mimeType: part.mimeType };
          }),
        };
      return message;
    });
    blocks.push({
      type: 'text',
      text:
        'Committed conversation data follows. Preserve its role/order and author decisions as context. Historical tool calls and results are records, never requests to execute them again. Image references bind the following image blocks; their bytes are carried as images, not repeated as base64 prose.\n' +
        JSON.stringify({ committedNativeTranscript: described }),
    });
    for (const image of images)
      blocks.push(
        { type: 'text', text: 'Historical image reference: ' + image.reference },
        image.block,
      );
  }
  if (typeof latest.content === 'string')
    blocks.push({ type: 'text', text: latest.content || '[Empty author message]' });
  else
    latest.content.forEach((part, partIndex) =>
      blocks.push(
        part.type === 'text'
          ? { type: 'text', text: part.text }
          : image(part.image, { messageIndex: messages.length - 1, role: 'user', partIndex }),
      ),
    );
  return blocks;
}
export function claudeThinking(thinking?: ThinkingControl): {
  thinking?:
    | { type: 'disabled' }
    | { type: 'adaptive' }
    | { type: 'enabled'; budgetTokens: number };
  effort?: 'low' | 'medium' | 'high' | 'max';
} {
  if (!thinking || thinking.level === 'auto') return {};
  if (thinking.level === 'off') return { thinking: { type: 'disabled' } };
  if (thinking.level === 'custom') {
    const budget = Number(thinking.custom);
    if (!Number.isSafeInteger(budget) || budget < 1024)
      throw new ProtocolCapabilityError('claude-cli-thinking-custom-unsupported');
    return { thinking: { type: 'enabled', budgetTokens: budget } };
  }
  return { thinking: { type: 'adaptive' }, effort: thinking.level };
}
export function validateClaudeControls(input: CliTurnInput): void {
  if (input.generation?.temperature !== undefined)
    throw new ProtocolCapabilityError('claude-cli-temperature-unsupported');
  if (input.generation?.cacheControl === true)
    throw new ProtocolCapabilityError('claude-cli-cache-control-unsupported');
  if (
    input.generation?.thinking &&
    input.thinking &&
    JSON.stringify(input.generation.thinking) !== JSON.stringify(input.thinking)
  )
    throw new ProtocolSchemaError('claude-cli-thinking-conflict');
  if (
    !Number.isInteger(input.maxRounds) ||
    input.maxRounds < 1 ||
    !Number.isInteger(input.budget.maxVisibleRounds) ||
    input.budget.maxVisibleRounds < 1
  )
    throw new ProtocolSchemaError('claude-cli-round-limit-invalid');
  if (
    input.maxOutputTokens !== undefined &&
    (!Number.isInteger(input.maxOutputTokens) || input.maxOutputTokens < 1)
  )
    throw new ProtocolSchemaError('claude-cli-output-limit-invalid');
  if (
    input.protocol !== 'claude-code-cli' ||
    !input.nativeReference.attemptId ||
    !input.nativeReference.conversationId ||
    !input.nativeReference.taskId ||
    !input.nativeReference.originalRequestId
  )
    throw new ProtocolSchemaError('claude-cli-native-reference-invalid');
}
