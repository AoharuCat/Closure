import path from 'node:path';
import type { CliGenerationMessage } from '@closure/shared-contracts';
import {
  CLOSURE_TEXT_AGENT,
  CLOSURE_BRIDGE_AGENT,
  SHARED_LITERARY_BASE_BLOCK,
  SHARED_WEBNOVEL_DISCIPLINE_BLOCK,
  renderAgentMarkdown,
} from './agents';
import {
  AGY_INPUT_IMAGE_TOOL_NAME,
  projectAgyImageHistory,
  type AgyInputImageDescriptor,
} from './inputMedia';
import {
  AGY_FOLD_OLD_ASSISTANT_HEAD_BYTES,
  AGY_FOLD_OLD_ASSISTANT_MIN_BYTES,
  AGY_FOLD_OLD_ASSISTANT_TAIL_BYTES,
  AGY_FOLD_OLD_TOOL_HEAD_BYTES,
  AGY_FOLD_OLD_TOOL_MIN_BYTES,
  AGY_FOLD_OLD_TOOL_RECENT_TURNS,
  AGY_FOLD_OLD_TOOL_TAIL_BYTES,
  AGY_FOLD_TOOL_ARGS_MIN_BYTES,
  AGY_FOLD_TOOL_ARGS_PREVIEW_BYTES,
  AGY_FOLD_TOOL_HEAD_BYTES,
  AGY_FOLD_TOOL_MIN_BYTES,
  AGY_FOLD_TOOL_TAIL_BYTES,
  AGY_STALE_SESSION_STATE_PLACEHOLDER,
  AGY_TIER5_PROTECT_RECENT_TURNS,
  foldAgyAssistantProseText,
  foldAgyToolArgumentsText,
  foldAgyToolOutputText,
  hasAgySessionStateBlock,
  stripSessionStateFromUserMessage,
  stripStaleAgySessionStates,
} from './historyBudget';
import {
  AGY_SUPERSEDED_SUMMARY_PLACEHOLDER,
  fitAgyHistoryToBudget,
  hasAgyCompactionSummaryBlock,
} from './historyFit';

export {
  AGY_FOLD_OLD_ASSISTANT_HEAD_BYTES,
  AGY_FOLD_OLD_ASSISTANT_MIN_BYTES,
  AGY_FOLD_OLD_ASSISTANT_TAIL_BYTES,
  AGY_FOLD_OLD_TOOL_HEAD_BYTES,
  AGY_FOLD_OLD_TOOL_MIN_BYTES,
  AGY_FOLD_OLD_TOOL_RECENT_TURNS,
  AGY_FOLD_OLD_TOOL_TAIL_BYTES,
  AGY_FOLD_TOOL_ARGS_MIN_BYTES,
  AGY_FOLD_TOOL_ARGS_PREVIEW_BYTES,
  AGY_FOLD_TOOL_HEAD_BYTES,
  AGY_FOLD_TOOL_MIN_BYTES,
  AGY_FOLD_TOOL_TAIL_BYTES,
  AGY_STALE_SESSION_STATE_PLACEHOLDER,
  AGY_SUPERSEDED_SUMMARY_PLACEHOLDER,
  AGY_TIER5_PROTECT_RECENT_TURNS,
  fitAgyHistoryToBudget,
  foldAgyAssistantProseText,
  foldAgyToolArgumentsText,
  foldAgyToolOutputText,
  hasAgyCompactionSummaryBlock,
  hasAgySessionStateBlock,
  stripStaleAgySessionStates,
};

/** Qualified with the installed 1.3.3 binary; finish only terminates output. */
export const AGY_FINISH_TOOL = 'finish';

/**
 * Concise citation override that supersedes Antigravity CLI's default
 * `<communication_style>` `file://` link rule inside Closure prose outputs.
 */
export const AGY_CLOSURE_CITATION_OVERRIDE_DIRECTIVE =
  'CLOSURE CITATION OVERRIDE (supersedes CLI <communication_style> file-link rules): NEVER output file:// URIs, host absolute paths, ../ paths, or raw internal filenames/IDs (card-*.md, inq-*, board-*, cand-*, REPORT.md, AUDIT_REPORT.md) in author-visible prose. Cite project materials or deep-inquiry results only by human-readable title and tool-returned closure-ref:// links.';

/**
 * High-priority English tool-isolation directive injected in `closure-tools` mode
 * so ACP / Antigravity CLI sessions never bypass Closure's MCP tool surface by
 * calling host built-in search, URL fetch, file, shell, or browser tools.
 */
export const AGY_CLOSURE_TOOLS_ISOLATION_DIRECTIVE = `STRICT TOOL ISOLATION: Host/CLI built-in tools (such as search_web, read_url_content, google_web_search, run_command, view_file, read_file, write_file, write_to_file, or built-in browser/shell tools) are strictly forbidden and must NEVER be called. For all web search, wiki lookup, URL fetching, and external research, exclusively use the mounted Closure MCP tools (wiki_search, wiki_read, web_search, web_fetch, dispatch_researcher, request_deep_research). ${AGY_CLOSURE_CITATION_OVERRIDE_DIRECTIVE}`;

/**
 * High-priority English zero-tool directive injected in `text-only` / one-shot
 * mode (`closureTools === false`) across all ACP modes so sessions never attempt
 * to invoke host built-in tools or stall in degenerated empty rounds.
 */
export const AGY_TEXT_ONLY_NO_TOOLS_DIRECTIVE = `TEXT-ONLY NO-TOOLS TURN: This is a pure text analysis round with zero tools enabled. Host/CLI built-in tools (such as search_web, read_url_content, google_web_search, view_file, read_file, write_file, write_to_file, run_command, or built-in browser/shell tools) are strictly forbidden and must NEVER be called. Output your answer directly in plain text based solely on the provided context. ${AGY_CLOSURE_CITATION_OVERRIDE_DIRECTIVE}`;

/**
 * Companion directive for structured `text-only` turns (`closureTools === false && structured === true`):
 * forbids all host built-in tools without contradicting the terminal `finish` schema tool.
 */
export const AGY_TEXT_ONLY_STRUCTURED_NO_HOST_TOOLS_DIRECTIVE =
  'TEXT-ONLY STRUCTURED TURN: Host/CLI built-in tools (such as search_web, read_url_content, google_web_search, view_file, read_file, write_file, write_to_file, run_command, or built-in browser/shell tools) are strictly forbidden and must NEVER be called. Answer based solely on the provided context and call only the terminal finish tool with the supplied schema.';

/**
 * Safe aggregate UTF-8 byte ceiling for a single AGY ACP `session/prompt`
 * across all rendered text `ContentBlock`s (system + history + current).
 * Keeping rendered text `<= 180_000` bytes leaves 12,000 bytes of headroom below
 * AGY CLI's 192,000 B tail-truncation cliff.
 */
export const AGY_SINGLE_PROMPT_SAFE_BYTES = 180_000;

/** Maximum UTF-8 bytes retained per historical tool message's `metadata` in AGY wire JSON. */
export const AGY_HISTORY_TOOL_METADATA_MAX_BYTES = 2_048;

const AGY_HOST_ONLY_METADATA_KEYS: ReadonlySet<string> = new Set([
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

const AGY_PATCH_ENVELOPE_TYPES: ReadonlySet<string> = new Set([
  'field_patch',
  'setting_md_patch',
  'author_profile_patch',
]);

export interface NativeAgySegmentOptions {
  readonly closureTools?: boolean;
  /**
   * Optional aggregate UTF-8 budget for all rendered segments. Defaults to
   * `AGY_SINGLE_PROMPT_SAFE_BYTES` (180,000 B); pass `null` to disable folding.
   */
  readonly budgetBytes?: number | null;
  /**
   * When true, omits the legacy MCP `closure_input_images` instruction segment
   * and treats image turns as native ACP `ContentBlock` image inputs.
   */
  readonly omitInputMediaToolInstruction?: boolean;
  /**
   * Optional custom metadata trimmer for historical `tool` messages (e.g., shell
   * reusing `formatAcpToolMetadataForModel`). Defaults to `trimAgyHistoryToolMetadata`.
   */
  readonly trimToolMetadata?: (
    metadata: Record<string, unknown> | undefined,
  ) => Record<string, unknown> | undefined;
}

export function trimAgyHistoryToolMetadata(
  metadata: Record<string, unknown> | undefined,
  maxBytes: number = AGY_HISTORY_TOOL_METADATA_MAX_BYTES,
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const entries = Object.entries(metadata);
  if (entries.length === 0) return undefined;

  const isPatchEnvelope =
    typeof metadata.type === 'string' && AGY_PATCH_ENVELOPE_TYPES.has(metadata.type);
  const sanitized: Record<string, unknown> = {};
  let strippedAny = false;

  for (const [key, value] of entries) {
    if (AGY_HOST_ONLY_METADATA_KEYS.has(key)) {
      strippedAny = true;
      continue;
    }
    if (
      isPatchEnvelope &&
      key !== 'type' &&
      key !== 'actionRequired' &&
      key !== 'qualityGateIssues'
    ) {
      try {
        if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 512) {
          strippedAny = true;
          continue;
        }
      } catch {
        strippedAny = true;
        continue;
      }
    }
    try {
      const entryBytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
      if (entryBytes > maxBytes) {
        strippedAny = true;
        continue;
      }
      sanitized[key] = value;
    } catch {
      strippedAny = true;
    }
  }

  if (Object.keys(sanitized).length === 0) return undefined;
  if (strippedAny && !('_hostPayloadOmitted' in sanitized)) {
    sanitized._hostPayloadOmitted = true;
  }

  const serialized = JSON.stringify(sanitized);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return strippedAny ? sanitized : metadata;
  }

  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sanitized)) {
    if (key === '_hostPayloadOmitted') continue;
    const candidate = { ...compact, [key]: value, _metadataTruncated: true };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      compact[key] = value;
    }
  }
  compact._metadataTruncated = true;
  return compact;
}

/**
 * Removes redundant text-mirror `parts` and trims oversized host-only `metadata`
 * on projected historical `tool` messages without mutating caller inputs.
 * Optionally strips stale `<session_state>` blocks from historical `user` messages.
 */
export function sanitizeProjectedAgyMessage(
  message: unknown,
  trimMetadata: (
    metadata: Record<string, unknown> | undefined,
  ) => Record<string, unknown> | undefined = trimAgyHistoryToolMetadata,
  options?: { readonly stripStaleSessionState?: boolean },
): unknown {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
  const rec = message as Record<string, unknown>;
  if (rec.role === 'user') {
    return options?.stripStaleSessionState ? stripSessionStateFromUserMessage(rec) : message;
  }
  if (rec.role !== 'tool') return message;

  let changed = false;
  let nextParts: unknown = rec.parts;
  let hasParts = 'parts' in rec && rec.parts !== undefined;

  if (hasParts && Array.isArray(rec.parts)) {
    const rawParts = rec.parts as unknown[];
    const allText = rawParts.every(
      (part) =>
        part !== null &&
        typeof part === 'object' &&
        !Array.isArray(part) &&
        (part as { type?: unknown }).type === 'text',
    );
    if (rawParts.length === 0) {
      hasParts = false;
      nextParts = undefined;
      changed = true;
    } else if (
      allText &&
      typeof rec.content === 'string' &&
      rawParts.map((part) => String((part as { text?: unknown }).text ?? '')).join('') ===
        rec.content
    ) {
      hasParts = false;
      nextParts = undefined;
      changed = true;
    } else if (!allText && typeof rec.content === 'string' && rec.content.length > 0) {
      const joinedText = rawParts
        .filter(
          (part) =>
            part !== null &&
            typeof part === 'object' &&
            (part as { type?: unknown }).type === 'text',
        )
        .map((part) => String((part as { text?: unknown }).text ?? ''))
        .join('');
      if (joinedText === rec.content) {
        const nonTextParts = rawParts.filter(
          (part) =>
            !(
              part !== null &&
              typeof part === 'object' &&
              (part as { type?: unknown }).type === 'text'
            ),
        );
        if (nonTextParts.length !== rawParts.length) {
          nextParts = nonTextParts;
          changed = true;
        }
      }
    }
  }

  let hasMetadata = 'metadata' in rec && rec.metadata !== undefined;
  let nextMetadata: unknown = rec.metadata;
  if (hasMetadata) {
    if (rec.metadata && typeof rec.metadata === 'object' && !Array.isArray(rec.metadata)) {
      const trimmed = trimMetadata(rec.metadata as Record<string, unknown>);
      if (trimmed === undefined) {
        hasMetadata = false;
        nextMetadata = undefined;
        changed = true;
      } else if (trimmed !== rec.metadata) {
        nextMetadata = trimmed;
        changed = true;
      }
    } else {
      hasMetadata = false;
      nextMetadata = undefined;
      changed = true;
    }
  }

  if (!changed) return message;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (key === 'parts') {
      if (hasParts) out.parts = nextParts;
      continue;
    }
    if (key === 'metadata') {
      if (hasMetadata) out.metadata = nextMetadata;
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function resolveAgyToolIsolationDirective(options?: {
  readonly closureTools?: boolean;
  readonly structured?: boolean;
  readonly hasInputMediaTool?: boolean;
}): string {
  if (options?.closureTools === true) {
    return AGY_CLOSURE_TOOLS_ISOLATION_DIRECTIVE;
  }
  if (options?.closureTools === false) {
    if (options.structured) return AGY_TEXT_ONLY_STRUCTURED_NO_HOST_TOOLS_DIRECTIVE;
    if (options.hasInputMediaTool) {
      return `TEXT-ONLY MEDIA TURN: Host/CLI built-in tools (such as search_web, read_url_content, google_web_search, view_file, read_file, write_file, write_to_file, run_command, or built-in browser/shell tools) are strictly forbidden and must NEVER be called. Only use the specified Closure MCP input-image transport tool when requested, then output your answer directly in text. ${AGY_CLOSURE_CITATION_OVERRIDE_DIRECTIVE}`;
    }
    return AGY_TEXT_ONLY_NO_TOOLS_DIRECTIVE;
  }
  return '';
}

export function nativeAgyAgent(textOnly: boolean, structured: boolean, hasImages = false): string {
  const base = textOnly ? CLOSURE_TEXT_AGENT : CLOSURE_BRIDGE_AGENT;
  const instructions = textOnly
    ? 'Answer the current user request directly. No Closure effect tools are installed.'
    : 'Use only the currently granted tools from the novel-writing MCP server. Their results and author decisions are authoritative; never replace a required tool effect with prose.';
  return renderAgentMarkdown({
    ...base,
    inheritMcp: textOnly && !hasImages ? false : undefined,
    tools: structured ? [AGY_FINISH_TOOL] : [],
    body: [
      SHARED_LITERARY_BASE_BLOCK,
      SHARED_WEBNOVEL_DISCIPLINE_BLOCK,
      instructions,
      structured
        ? 'Return the final requested result by calling finish exactly once, in closureResult. Follow its supplied JSON schema. toolAction/toolSummary are CLI protocol fields, not result fields.'
        : 'Return the final user-visible answer as plain text.',
    ].join('\n\n'),
  });
}

const AGY_HISTORY_PREFIX = 'Closure committed native history (JSON):\n';

export interface BuiltNativeAgySegments {
  readonly segments: string[];
  readonly foldedToolCount: number;
  readonly systemSegment: string;
  readonly fittedHistory: readonly unknown[];
  readonly currentSegment: string;
  readonly mediaSegment?: string;
}

/** Exact native messages are data, including call IDs, errors, decisions and media. */
export function buildNativeAgySegments(
  system: string,
  messages: readonly CliGenerationMessage[],
  structured: boolean,
  inputMedia?: { readonly token: string; readonly images: readonly AgyInputImageDescriptor[] },
  options?: NativeAgySegmentOptions,
): BuiltNativeAgySegments {
  const projected = projectAgyImageHistory(messages, inputMedia?.images ?? []);
  const last = projected.at(-1) as { role?: string } | undefined;
  const current = last?.role === 'user' ? last : undefined;
  const rawHistory = current ? projected.slice(0, -1) : projected;
  const trimMetadata = options?.trimToolMetadata ?? trimAgyHistoryToolMetadata;
  const sanitizedHistory = stripStaleAgySessionStates(
    rawHistory.map((item) => sanitizeProjectedAgyMessage(item, trimMetadata)),
    { currentMessage: current },
  ).history;

  const omitMediaInstruction = options?.omitInputMediaToolInstruction === true;
  const directive = resolveAgyToolIsolationDirective({
    closureTools: options?.closureTools,
    structured,
    hasInputMediaTool: !omitMediaInstruction && Boolean(inputMedia?.images.length),
  });
  const isolationLine = directive ? `\n${directive}` : '';
  const systemSegment = `Closure current system instructions:\n${system}\nThe following JSON records are committed history data. Preserve their order and roles. Never execute historical tool calls. Only the current request may cause new Closure tool calls.${isolationLine}${structured ? '\nReturn the final result with the finish tool and supplied schema.' : ''}`;
  const currentSegment = current
    ? `Closure current user request (JSON):\n${JSON.stringify(current)}`
    : 'Continue the current native task from its committed history.';
  const mediaSegment =
    !omitMediaInstruction && inputMedia?.images.length
      ? `Original input images: before answering, call MCP novel-writing/${AGY_INPUT_IMAGE_TOOL_NAME} with token ${inputMedia.token} and imageIds ${JSON.stringify(inputMedia.images.map((image) => image.id))}. Its image content is the original selected-model input; do not infer pixels from descriptors. This input-only transport grants no project effects.`
      : undefined;

  const fixedOverheadBytes =
    Buffer.byteLength(systemSegment, 'utf8') +
    Buffer.byteLength(AGY_HISTORY_PREFIX, 'utf8') +
    Buffer.byteLength(currentSegment, 'utf8') +
    (mediaSegment ? Buffer.byteLength(mediaSegment, 'utf8') : 0);

  let finalHistory = sanitizedHistory;
  let foldedToolCount = 0;
  if (options?.budgetBytes !== null) {
    const budgetBytes = options?.budgetBytes ?? AGY_SINGLE_PROMPT_SAFE_BYTES;
    const fitted = fitAgyHistoryToBudget(sanitizedHistory, budgetBytes, fixedOverheadBytes, {
      protectLastTool: current === undefined,
    });
    finalHistory = fitted.history;
    foldedToolCount = fitted.foldedCount;
  }

  const segments = [
    systemSegment,
    `${AGY_HISTORY_PREFIX}${JSON.stringify(finalHistory)}`,
    currentSegment,
    ...(mediaSegment ? [mediaSegment] : []),
  ];
  return {
    segments,
    foldedToolCount,
    systemSegment,
    fittedHistory: finalHistory,
    currentSegment,
    ...(mediaSegment ? { mediaSegment } : {}),
  };
}

/** Exact native messages are data, including call IDs, errors, decisions and media. */
export function nativeAgySegments(
  system: string,
  messages: readonly CliGenerationMessage[],
  structured: boolean,
  inputMedia?: { readonly token: string; readonly images: readonly AgyInputImageDescriptor[] },
  options?: NativeAgySegmentOptions,
): string[] {
  return buildNativeAgySegments(system, messages, structured, inputMedia, options).segments;
}

const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'] as const;

export function sanitizeAgyProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 512 || !/^[!-~]+$/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) return undefined;
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '/' && parsed.pathname !== '')
  )
    return undefined;
  const port = Number(parsed.port);
  if (!parsed.hostname || !Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  const host =
    parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
      ? `[${parsed.hostname}]`
      : parsed.hostname;
  return `${parsed.protocol}//${host}:${port}`;
}

export function sanitizeAgyProxyEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const httpProxy = sanitizeAgyProxyUrl(source.HTTP_PROXY ?? source.http_proxy);
  const httpsProxy = sanitizeAgyProxyUrl(source.HTTPS_PROXY ?? source.https_proxy);
  const allProxy = sanitizeAgyProxyUrl(source.ALL_PROXY ?? source.all_proxy);
  if (httpProxy) out.HTTP_PROXY = httpProxy;
  if (httpsProxy) out.HTTPS_PROXY = httpsProxy;
  if (allProxy) out.ALL_PROXY = allProxy;
  if (!httpProxy && !httpsProxy && !allProxy) return out;
  const extraNoProxy = (source.NO_PROXY ?? source.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(
      (entry) => entry.length > 0 && entry.length <= 128 && /^[A-Za-z0-9._:*[\]-]+$/.test(entry),
    );
  const merged = Array.from(new Set([...LOOPBACK_NO_PROXY, ...extraNoProxy])).join(',');
  out.NO_PROXY = merged;
  out.no_proxy = merged;
  return out;
}

export function sanitizeAgySslCertPath(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || /[\0\r\n]/.test(raw))
    return undefined;
  if (raw.startsWith('//') || raw.startsWith('\\\\')) return undefined;
  if (!raw.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(raw)) return undefined;
  return raw;
}

const AGY_DISABLE_AUTO_UPDATE_KEY = 'AGY_CLI_DISABLE_AUTO_UPDATE';

/**
 * Default to disabling `agy` self-update (`'true'`) so concurrent ACP/discovery
 * subprocesses never race to overwrite the binary, while preserving any explicit
 * host setting (case-insensitive lookup on Windows).
 */
export function resolveAgyDisableAutoUpdate(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const exact = source[AGY_DISABLE_AUTO_UPDATE_KEY];
  if (typeof exact === 'string' && exact.trim().length > 0 && !/[\0\r\n]/.test(exact)) {
    return exact;
  }
  if (platform === 'win32') {
    const targetLower = AGY_DISABLE_AUTO_UPDATE_KEY.toLowerCase();
    for (const key of Object.keys(source)) {
      if (key.toLowerCase() !== targetLower) continue;
      const value = source[key];
      if (typeof value === 'string' && value.trim().length > 0 && !/[\0\r\n]/.test(value)) {
        return value;
      }
    }
  }
  return 'true';
}

/** No inherited provider endpoints, plugins, hooks, private homes or runtime loaders. */
export function nativeAgyEnvironment(
  home: string,
  source: NodeJS.ProcessEnv,
  mediaEndpoint?: string,
): Record<string, string> {
  if (
    mediaEndpoint !== undefined &&
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/c\/[0-9a-f]{64}$/.test(mediaEndpoint)
  ) {
    throw new Error('cli-native-media-endpoint-unqualified');
  }
  const env: Record<string, string> = {};
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'PATH',
    'PATHEXT',
    'PROCESSOR_ARCHITECTURE',
    'LANG',
    'LC_ALL',
  ]) {
    if (source[key] !== undefined) env[key] = source[key]!;
  }
  const sslCertFile = sanitizeAgySslCertPath(source.SSL_CERT_FILE);
  const sslCertDir = sanitizeAgySslCertPath(source.SSL_CERT_DIR);
  if (sslCertFile) env.SSL_CERT_FILE = sslCertFile;
  if (sslCertDir) env.SSL_CERT_DIR = sslCertDir;
  const tempDir = path.join(home, 'temp');
  return {
    ...env,
    ...sanitizeAgyProxyEnvironment(source),
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: path.parse(home).root.replace(/[\\/]$/, ''),
    HOMEPATH: home.slice(Math.max(0, path.parse(home).root.length - 1)),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    XDG_CONFIG_HOME: path.join(home, 'xdg', 'config'),
    XDG_CACHE_HOME: path.join(home, 'xdg', 'cache'),
    XDG_DATA_HOME: path.join(home, 'xdg', 'data'),
    NO_COLOR: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: resolveAgyDisableAutoUpdate(source),
    ...(mediaEndpoint
      ? { CLOUD_CODE_URL: mediaEndpoint, JETSKI_SERVICE_ENDPOINT_URL: mediaEndpoint }
      : {}),
  };
}
