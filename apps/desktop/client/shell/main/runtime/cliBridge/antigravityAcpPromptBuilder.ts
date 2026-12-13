import type { ContentBlock } from '@agentclientprotocol/sdk/unstable';
import type {
  CliAssistantBatch,
  CliGenerationMessage,
  CliToolReply,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import { coerceToolArgumentsByJsonSchema } from '@closure/shared-contracts/agent-tools';
import {
  prepareAgyInputImages,
  projectAgyImageHistory,
  type AgyInputImage,
} from '@closure/model-protocols/antigravityCli/inputMedia';
import {
  AGY_CLOSURE_TOOLS_ISOLATION_DIRECTIVE,
  AGY_HISTORY_TOOL_METADATA_MAX_BYTES,
  AGY_TEXT_ONLY_NO_TOOLS_DIRECTIVE,
  buildNativeAgySegments,
  fitAgyHistoryToBudget,
  sanitizeProjectedAgyMessage,
  stripStaleAgySessionStates,
  trimAgyHistoryToolMetadata,
  type BuiltNativeAgySegments,
} from '@closure/model-protocols/antigravityCli/nativeProtocol';
import { formatAcpToolMetadataForModel } from './antigravityAcpMcpHttp';
import { DEFAULT_SLASH_COMMAND_SET, defuseSlashCommands } from './antigravityAcpOutputFilter';
import {
  ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES,
  ACP_CHUNKED_REPLAY_MAX_BYTES,
  ACP_CHUNKED_REPLAY_MAX_SEED_CHUNKS,
  ACP_MAX_TEXT_BLOCK_BYTES,
  ACP_SINGLE_PROMPT_SAFE_BYTES,
  AntigravityAcpInputTransferError,
  assertQualifiedAcpInputTransfer,
  finalizeAcpSeedRoundBlocks,
  planAcpChunkedSeedReplay,
  QUALIFIED_INPUT_TRANSFER_BYTES,
  splitUtf8TextBlocks,
  type AcpPromptBuildMode,
  type PrepareAcpPromptPayloadOptions,
  type PreparedAcpPromptPayload,
} from './antigravityAcpSeedReplay';

export {
  ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES,
  ACP_CHUNKED_REPLAY_MAX_BYTES,
  ACP_CHUNKED_REPLAY_MAX_SEED_CHUNKS,
  ACP_MAX_TEXT_BLOCK_BYTES,
  ACP_SINGLE_PROMPT_SAFE_BYTES,
  AGY_CLOSURE_TOOLS_ISOLATION_DIRECTIVE,
  AGY_TEXT_ONLY_NO_TOOLS_DIRECTIVE,
  AntigravityAcpInputTransferError,
  assertQualifiedAcpInputTransfer,
  finalizeAcpSeedRoundBlocks,
  QUALIFIED_INPUT_TRANSFER_BYTES,
  splitUtf8TextBlocks,
  type AcpPromptBuildMode,
  type PrepareAcpPromptPayloadOptions,
  type PreparedAcpPromptPayload,
};

/**
 * Maximum UTF-8 bytes retained per historical tool message's `metadata` in ACP
 * wire JSON after host-only payload stripping.
 */
export const ACP_HISTORY_TOOL_METADATA_MAX_BYTES = AGY_HISTORY_TOOL_METADATA_MAX_BYTES;

/**
 * Reuses `formatAcpToolMetadataForModel` (live MCP reply trimmer) and tightens
 * historical tool `metadata` for ACP wire JSON by stripping host-only blobs
 * and bounding per-tool metadata to `ACP_HISTORY_TOOL_METADATA_MAX_BYTES`.
 */
export function compactAcpToolMetadataForHistory(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const formatted = formatAcpToolMetadataForModel(metadata);
  if (!formatted) return undefined;
  let parsed: unknown;
  try {
    parsed = (JSON.parse(formatted) as { metadata?: unknown }).metadata;
  } catch {
    return trimAgyHistoryToolMetadata(metadata, ACP_HISTORY_TOOL_METADATA_MAX_BYTES);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  return trimAgyHistoryToolMetadata(
    parsed as Record<string, unknown>,
    ACP_HISTORY_TOOL_METADATA_MAX_BYTES,
  );
}

const ACP_CONTINUATION_PREFIX = 'Closure continuation messages (JSON):\n';
const MAX_SLASH_BUDGET_ADJUST_PASSES = 3;

function utf8SegmentsBytes(segments: readonly string[]): number {
  return segments.reduce((total, segment) => total + Buffer.byteLength(segment, 'utf8'), 0);
}

function renderFullModeSegmentsWithImages(
  system: string,
  messages: readonly CliGenerationMessage[],
  structured: boolean,
  images: readonly AgyInputImage[],
  budgetBytes: number,
  closureTools?: boolean,
): BuiltNativeAgySegments {
  return buildNativeAgySegments(
    system,
    messages,
    structured,
    images.length > 0 ? { token: 'acp-native-image', images } : undefined,
    {
      ...(closureTools !== undefined ? { closureTools } : {}),
      budgetBytes,
      omitInputMediaToolInstruction: true,
      trimToolMetadata: compactAcpToolMetadataForHistory,
    },
  );
}

function renderContinuationModeSegments(
  suffixMessages: readonly CliGenerationMessage[],
  images: readonly AgyInputImage[],
  budgetBytes: number,
): { readonly segments: string[]; readonly foldedToolCount: number } {
  const projected =
    images.length > 0 ? projectAgyImageHistory(suffixMessages, images) : suffixMessages;
  const sanitized = stripStaleAgySessionStates(
    projected.map((item) => sanitizeProjectedAgyMessage(item, compactAcpToolMetadataForHistory)),
  ).history;
  const last = sanitized.at(-1) as { role?: string } | undefined;
  const endsWithUser = last?.role === 'user';
  const { history: fitted, foldedCount } = fitAgyHistoryToBudget(
    sanitized,
    budgetBytes,
    Buffer.byteLength(ACP_CONTINUATION_PREFIX, 'utf8'),
    { protectLastTool: !endsWithUser },
  );
  return {
    segments: [`${ACP_CONTINUATION_PREFIX}${JSON.stringify(fitted)}`],
    foldedToolCount: foldedCount,
  };
}

export function prepareAcpPromptPayload(
  options: PrepareAcpPromptPayloadOptions,
): PreparedAcpPromptPayload {
  const images = prepareAgyInputImages(options.messages);
  const maxTransferBytes = options.maxTransferBytes ?? ACP_SINGLE_PROMPT_SAFE_BYTES;
  const baselineSlashCommands = options.slashCommands
    ? Array.from(options.slashCommands)
    : DEFAULT_SLASH_COMMAND_SET;

  const renderForBudget = (budgetBytes: number) =>
    options.mode === 'continuation'
      ? renderContinuationModeSegments(options.messages, images, budgetBytes)
      : renderFullModeSegmentsWithImages(
          options.system,
          options.messages,
          options.structured,
          images,
          budgetBytes,
          options.closureTools,
        );

  let effectiveBudget = maxTransferBytes;
  let rendered = renderForBudget(effectiveBudget);
  let defusedSegments = rendered.segments.map((segment) =>
    defuseSlashCommands(segment, baselineSlashCommands),
  );

  for (let pass = 0; pass < MAX_SLASH_BUDGET_ADJUST_PASSES; pass++) {
    const defusedBytes = utf8SegmentsBytes(defusedSegments);
    if (defusedBytes <= maxTransferBytes) break;
    const rawBytes = utf8SegmentsBytes(rendered.segments);
    const slashOverhead = Math.max(0, defusedBytes - rawBytes);
    if (slashOverhead === 0) break;
    const nextBudget = Math.max(0, maxTransferBytes - slashOverhead);
    if (nextBudget >= effectiveBudget) break;
    effectiveBudget = nextBudget;
    rendered = renderForBudget(effectiveBudget);
    defusedSegments = rendered.segments.map((segment) =>
      defuseSlashCommands(segment, baselineSlashCommands),
    );
  }

  const defusedBytes = utf8SegmentsBytes(defusedSegments);
  if (defusedBytes > maxTransferBytes && options.allowChunkedSeedReplay === true) {
    if (options.mode === 'continuation') {
      if (!options.fullMessages) {
        throw new AntigravityAcpInputTransferError(defusedBytes);
      }
      return prepareAcpPromptPayload({
        ...options,
        mode: 'full',
        messages: options.fullMessages,
        allowChunkedSeedReplay: true,
      });
    }
    if ('fittedHistory' in rendered) {
      return planAcpChunkedSeedReplay(
        rendered as BuiltNativeAgySegments,
        defusedBytes,
        options,
        images,
        baselineSlashCommands,
      );
    }
  }

  const totalTextBytes = assertQualifiedAcpInputTransfer(defusedSegments, maxTransferBytes);
  return {
    mode: options.mode,
    textSegments: rendered.segments,
    images,
    hasImages: images.length > 0,
    totalTextBytes,
    maxTransferBytes,
    foldedToolCount: rendered.foldedToolCount,
  };
}

export function finalizeAcpPromptBlocks(
  payload: PreparedAcpPromptPayload,
  slashCommands: Iterable<string> = DEFAULT_SLASH_COMMAND_SET,
  maxTextBlockBytes: number = ACP_MAX_TEXT_BLOCK_BYTES,
): ContentBlock[] {
  const commandList = Array.from(slashCommands);
  const defusedSegments = payload.textSegments.map((segment) =>
    defuseSlashCommands(segment, commandList),
  );
  assertQualifiedAcpInputTransfer(
    defusedSegments,
    payload.maxTransferBytes ?? ACP_SINGLE_PROMPT_SAFE_BYTES,
  );
  const blocks: ContentBlock[] = [];
  for (const defused of defusedSegments) {
    blocks.push(...splitUtf8TextBlocks(defused, maxTextBlockBytes));
  }
  for (const image of payload.images) {
    blocks.push({
      type: 'image',
      data: image.data,
      mimeType: image.mimeType,
    });
  }
  return blocks;
}

export interface BuildAcpPromptBlocksOptions extends PrepareAcpPromptPayloadOptions {
  readonly slashCommands?: Iterable<string>;
  readonly maxTextBlockBytes?: number;
}

export function preflightAcpTurnPayload(
  input: {
    readonly system: string;
    readonly structured: boolean;
    readonly closureTools: boolean;
  },
  messages: readonly CliGenerationMessage[],
): void {
  prepareAcpPromptPayload({
    mode: 'full',
    system: input.system,
    messages,
    structured: input.structured,
    closureTools: input.closureTools,
    allowChunkedSeedReplay: true,
  });
}

export function preflightAcpTurnIfCold(params: {
  readonly spec: {
    readonly system: string;
    readonly structured: boolean;
    readonly closureTools: boolean;
  };
  readonly messages: readonly CliGenerationMessage[];
  readonly skipForWarmReuse: boolean;
}): void {
  if (!params.skipForWarmReuse) preflightAcpTurnPayload(params.spec, params.messages);
}

export function isAcpContinuationTransferable(
  input: {
    readonly system: string;
    readonly structured: boolean;
    readonly closureTools: boolean;
  },
  suffixMessages: readonly CliGenerationMessage[],
): boolean {
  try {
    prepareAcpPromptPayload({
      mode: 'continuation',
      system: input.system,
      messages: suffixMessages,
      structured: input.structured,
      closureTools: input.closureTools,
      allowChunkedSeedReplay: false,
    });
    return true;
  } catch (error) {
    if (error instanceof AntigravityAcpInputTransferError) return false;
    throw error;
  }
}

export function validateAcpPostAssistantPayload(params: {
  readonly spec: {
    readonly system: string;
    readonly structured: boolean;
    readonly closureTools: boolean;
  };
  readonly needsFullCheck: boolean;
  readonly messages: readonly CliGenerationMessage[];
  readonly batchStart: number;
  readonly allowChunked: boolean;
}): boolean {
  const checked = prepareAcpPromptPayload({
    mode: params.needsFullCheck ? 'full' : 'continuation',
    ...params.spec,
    messages: params.needsFullCheck ? params.messages : params.messages.slice(params.batchStart),
    fullMessages: params.messages,
    allowChunkedSeedReplay: params.allowChunked,
  });
  return !params.needsFullCheck && checked.mode === 'full';
}

export function appendAcpAssistantBatchMessages(
  messages: CliGenerationMessage[],
  batch: CliAssistantBatch,
  toolsForBatch: readonly PiNativeToolSpec[],
  replies: readonly CliToolReply[],
): void {
  const schemaByTool = new Map(toolsForBatch.map((spec) => [spec.id, spec.parametersJson]));
  messages.push({
    role: 'assistant',
    content: batch.text,
    ...(batch.reasoning ? { reasoning_content: batch.reasoning } : {}),
    toolCalls: batch.toolCalls.map((call) => {
      const schema = schemaByTool.get(call.name);
      const committedArgs =
        schema === undefined
          ? call.arguments
          : coerceToolArgumentsByJsonSchema(call.arguments, schema);
      return { ...call, arguments: JSON.stringify(committedArgs) };
    }),
  });
  for (const reply of replies) {
    messages.push({
      role: 'tool',
      toolCallId: reply.id,
      content: reply.output,
      isError: reply.isError,
      ...(reply.metadata ? { metadata: reply.metadata } : {}),
    });
  }
}

export function buildAcpPromptBlocks(options: BuildAcpPromptBlocksOptions): {
  readonly payload: PreparedAcpPromptPayload;
  readonly blocks: ContentBlock[];
} {
  const commandList = options.slashCommands
    ? Array.from(options.slashCommands)
    : DEFAULT_SLASH_COMMAND_SET;
  const payload = prepareAcpPromptPayload({
    ...options,
    slashCommands: commandList,
  });
  const blocks = finalizeAcpPromptBlocks(
    payload,
    commandList,
    options.maxTextBlockBytes ?? ACP_MAX_TEXT_BLOCK_BYTES,
  );
  return { payload, blocks };
}
