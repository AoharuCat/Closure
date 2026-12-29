export const ACP_MCP_TOTAL_TEXT_BUDGET_BYTES = 15_360;
export const ACP_MCP_OUTPUT_MAX_UTF8_BYTES = 12_000;
export const ACP_MCP_TRUNCATED_METADATA_MAX_BYTES = 2_800;

export const UNSUPPORTED_ACP_SCHEMA_KEYS = new Set([
  '$schema',
  '$defs',
  'definitions',
  '$id',
  '$anchor',
  '$dynamicAnchor',
  '$dynamicRef',
  '$recursiveAnchor',
  '$recursiveRef',
  '$vocabulary',
  '$comment',
  'propertyNames',
  'patternProperties',
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'dependencies',
  'unevaluatedProperties',
  'unevaluatedItems',
  'contains',
]);

export const SCHEMA_META_KEYS = ['description', 'title', 'default', 'example'] as const;

export const FORBIDDEN_OUTPUT_SCHEMA_KEYS = new Set([
  '$ref',
  '$defs',
  'definitions',
  'allOf',
  'oneOf',
  'prefixItems',
  ...UNSUPPORTED_ACP_SCHEMA_KEYS,
]);

export function extractSchemaMeta(node: Record<string, unknown>): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const k of SCHEMA_META_KEYS) {
    if (k in node && node[k] !== undefined) meta[k] = structuredClone(node[k]);
  }
  return meta;
}

const ACP_HOST_ONLY_METADATA_KEYS = new Set([
  'data',
  'before',
  'after',
  'patch',
  'cascadeFieldPatches',
  'hits',
  'entries',
  'mediaObservation',
  'webSnapshot',
  'sourceEvidence',
  'narrativeReadUsage',
]);

const ACP_PATCH_ENVELOPE_TYPES = new Set([
  'field_patch',
  'setting_md_patch',
  'author_profile_patch',
]);

const ACP_METADATA_INLINE_SOFT_BYTES = 4096;
const ACP_METADATA_MAX_BYTES = 8192;
const ACP_METADATA_MAX_ENTRY_BYTES = 2048;

/** Align tool reply metadata with Claude CLI while stripping oversized host-only patch blobs. */
export function formatAcpToolMetadataForModel(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const keys = Object.keys(metadata);
  if (keys.length === 0) return undefined;

  const isPatchEnvelope =
    typeof metadata.type === 'string' && ACP_PATCH_ENVELOPE_TYPES.has(metadata.type);
  const rawSerialized = (() => {
    try {
      return JSON.stringify({ metadata });
    } catch {
      return undefined;
    }
  })();
  if (
    rawSerialized &&
    !isPatchEnvelope &&
    Buffer.byteLength(rawSerialized, 'utf8') <= ACP_METADATA_INLINE_SOFT_BYTES
  ) {
    return rawSerialized;
  }

  const sanitized: Record<string, unknown> = {};
  let strippedAny = false;
  for (const [k, v] of Object.entries(metadata)) {
    if (ACP_HOST_ONLY_METADATA_KEYS.has(k)) {
      strippedAny = true;
      continue;
    }
    try {
      const entryBytes = Buffer.byteLength(JSON.stringify(v), 'utf8');
      if (entryBytes > ACP_METADATA_MAX_ENTRY_BYTES) {
        strippedAny = true;
        continue;
      }
      sanitized[k] = v;
    } catch {
      strippedAny = true;
    }
  }
  if (Object.keys(sanitized).length === 0) return undefined;
  if (strippedAny) sanitized._hostPayloadOmitted = true;

  let encoded = JSON.stringify({ metadata: sanitized });
  if (Buffer.byteLength(encoded, 'utf8') > ACP_METADATA_MAX_BYTES) {
    const compact: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(sanitized)) {
      if (k === '_hostPayloadOmitted') continue;
      const candidate = { ...compact, [k]: v, _metadataTruncated: true };
      if (
        Buffer.byteLength(JSON.stringify({ metadata: candidate }), 'utf8') <= ACP_METADATA_MAX_BYTES
      ) {
        compact[k] = v;
      }
    }
    compact._metadataTruncated = true;
    encoded = JSON.stringify({ metadata: compact });
  }
  return encoded;
}

const PRIORITY_METADATA_KEYS = [
  'ok',
  'mode',
  'section',
  'offsetChar',
  'returnedChars',
  'totalChars',
  'hasMore',
  'nextOffsetChar',
  'inquiryRunId',
  'displayTitle',
  'closureRef',
  'branchId',
  'totalCount',
] as const;

export function sliceTextByUtf8Budget(
  text: string,
  maxChars: number,
  maxUtf8Bytes: number,
  options?: { readonly preferLineBoundary?: boolean },
): { readonly text: string; readonly truncated: boolean; readonly keptChars: number } {
  const safeMaxChars = Math.max(0, Math.floor(maxChars));
  const safeMaxBytes = Math.max(0, Math.floor(maxUtf8Bytes));
  if (text.length <= safeMaxChars && Buffer.byteLength(text, 'utf8') <= safeMaxBytes) {
    return { text, truncated: false, keptChars: text.length };
  }
  let low = 0;
  let high = Math.min(text.length, safeMaxChars);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= safeMaxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) {
    end -= 1;
  }
  if (options?.preferLineBoundary && end > 0 && end < text.length) {
    const minLineBreak = Math.floor(end * 0.85);
    const lastNl = text.lastIndexOf('\n', end - 1);
    if (lastNl >= minLineBreak) {
      end = lastNl + 1;
    }
  }
  return { text: text.slice(0, end), truncated: true, keptChars: end };
}

function compactMetadataTextForBudget(
  metadataText: string | undefined,
  rawMetadata: Record<string, unknown> | undefined,
  maxBytes: number,
): string | undefined {
  if (!metadataText) return undefined;
  const origBytes = Buffer.byteLength(metadataText, 'utf8');
  if (origBytes <= maxBytes) return metadataText;
  const summary: Record<string, unknown> = {
    _metadataTruncated: true,
    originalBytes: origBytes,
  };
  if (rawMetadata) {
    for (const key of PRIORITY_METADATA_KEYS) {
      if (rawMetadata[key] === undefined) continue;
      const candidate = { ...summary, [key]: rawMetadata[key] };
      if (Buffer.byteLength(JSON.stringify({ metadata: candidate }), 'utf8') <= maxBytes) {
        summary[key] = rawMetadata[key];
      }
    }
  }
  const encoded = JSON.stringify({ metadata: summary });
  return Buffer.byteLength(encoded, 'utf8') <= maxBytes ? encoded : undefined;
}

function buildTruncationNotice(
  toolName: string,
  originalChars: number,
  originalBytes: number,
  keptChars: number,
): string {
  return `\n\n[ACP MCP 响应超长已安全截断：原长 ${originalChars} 字符（${originalBytes} 字节），已返回前 ${keptChars} 字符。请重新调用 ${toolName} 并使用更窄范围或分段参数（如 section / offsetChar=${keptChars} / maxChars / focus），切勿猜测 .closure/ 路径或外部临时文件。]`;
}

export function buildBoundedAcpMcpToolContent(
  toolName: string,
  output: string,
  metadataText: string | undefined,
  rawMetadata?: Record<string, unknown>,
): Array<{ type: 'text'; text: string }> {
  const safeOutput = typeof output === 'string' ? output : String(output ?? '');
  const outputBytes = Buffer.byteLength(safeOutput, 'utf8');
  const metaBytes = metadataText ? Buffer.byteLength(metadataText, 'utf8') : 0;
  if (
    outputBytes <= ACP_MCP_OUTPUT_MAX_UTF8_BYTES &&
    outputBytes + metaBytes <= ACP_MCP_TOTAL_TEXT_BUDGET_BYTES
  ) {
    return [
      { type: 'text', text: safeOutput },
      ...(metadataText ? [{ type: 'text' as const, text: metadataText }] : []),
    ];
  }

  const finalMeta = compactMetadataTextForBudget(
    metadataText,
    rawMetadata,
    ACP_MCP_TRUNCATED_METADATA_MAX_BYTES,
  );
  const finalMetaBytes = finalMeta ? Buffer.byteLength(finalMeta, 'utf8') : 0;
  const availableOutputBytes = Math.max(
    1024,
    Math.min(ACP_MCP_OUTPUT_MAX_UTF8_BYTES, ACP_MCP_TOTAL_TEXT_BUDGET_BYTES - finalMetaBytes),
  );
  const maxNoticeBytes = Buffer.byteLength(
    buildTruncationNotice(toolName, safeOutput.length, outputBytes, safeOutput.length),
    'utf8',
  );
  const bodyBudgetBytes = Math.max(256, availableOutputBytes - maxNoticeBytes);
  const sliced = sliceTextByUtf8Budget(safeOutput, safeOutput.length, bodyBudgetBytes, {
    preferLineBoundary: true,
  });
  const finalOutput = sliced.truncated
    ? `${sliced.text}${buildTruncationNotice(toolName, safeOutput.length, outputBytes, sliced.keptChars)}`
    : sliced.text;

  return [
    { type: 'text', text: finalOutput },
    ...(finalMeta ? [{ type: 'text' as const, text: finalMeta }] : []),
  ];
}
