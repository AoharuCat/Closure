import { extractJson } from '../nodes/extract-json';

export interface TavernPureProseSideNote {
  tag: string;
  content: string;
  unclosed?: boolean;
}

export interface ParsedPureProsePhase2Output {
  cleanProse: string;
  title?: string;
  sideNotes: TavernPureProseSideNote[];
  extractedFromJson?: boolean;
  candidateTitles?: string[];
  chapterId?: string;
  wordCount?: number;
}

const NON_PROSE_WIDGET_TAGS = [
  'think',
  'thinking',
  'thought',
  'cot',
  'think_nya',
  'report_nya',
  'os',
  'background',
  'scene_status',
  'mini_theater',
  'ta_choices',
  'wave_plan',
  'wave_mind',
  'wave_options',
  'wave_summary',
  'wave_review',
  'wave_comment',
  'wave_parallel',
  'details',
  'small',
  'options',
  'summary',
  'comment',
  '平行故事',
] as const;

const WIDGET_TAG_SET: ReadonlySet<string> = new Set(NON_PROSE_WIDGET_TAGS);
const WIDGET_OPEN_TAG_RE =
  /<(think|thinking|thought|cot|think_nya|report_nya|os|background|scene_status|mini_theater|ta_choices|wave_plan|wave_mind|wave_options|wave_summary|wave_review|wave_comment|wave_parallel|details|small|options|summary|comment|平行故事)(?:\s[^>]*)?>/gi;
const ORPHAN_THINK_CLOSE_RE = /<\/(think|thinking|thought|cot|think_nya)\s*>/i;
const CONTENT_WRAPPER_BLOCK_RE = /<content(?:\s[^>]*)?>([\s\S]*?)<\/content\s*>/gi;
const CONTENT_OPEN_ONLY_RE = /^\s*<content(?:\s[^>]*)?>\s*/i;
const CONTENT_CLOSE_ONLY_RE = /\s*<\/content\s*>\s*$/i;
const DRAFT_READY_TRAILER_RE = /\s*<DRAFT_READY>\s*$/i;
const DRAFT_JSON_DIRECTIVE_LINE =
  '输出 JSON: {title, text, wordCount, chapterId}（text 为完整中文正文）。';
const PURE_PROSE_DIRECTIVE_LINE =
  '输出格式（纯正文直出协议）：直接输出本章完整中文正文，禁止包裹 JSON 对象或 Markdown 代码围栏；可选首行写 `# 章节标题` 后空一行开始正文。';

/**
 * Strip non-prose widget blocks (`<think>`, `<thinking>`, `<scene_status>`, `<mini_theater>`, `<ta_choices>`)
 * into `sideNotes[]` with:
 * - self-closing tag safety (`<scene_status />` never swallows following prose),
 * - depth-counted matching for nested same-tag blocks (`<think>...<think>...</think>...</think>`),
 * - leading orphan `</think>` / `</thinking>` prefill tolerance,
 * - case-insensitive & unclosed-tail tolerance without ever swallowing prose.
 */
function stripNonProseWidgets(input: string): {
  text: string;
  sideNotes: TavernPureProseSideNote[];
} {
  const sideNotes: TavernPureProseSideNote[] = [];
  let prose = '';
  let cursor = 0;

  // Handle reasoning-prefill orphan closing `</think>` / `</thinking>` with no preceding opening tag.
  const orphanClose = ORPHAN_THINK_CLOSE_RE.exec(input);
  if (orphanClose) {
    const closeTag = (orphanClose[1] ?? '').toLowerCase();
    const beforeClose = input.slice(0, orphanClose.index);
    const hasPrecedingOpen = new RegExp(`<${closeTag}(?:\\s[^>]*)?>`, 'i').test(beforeClose);
    if (!hasPrecedingOpen) {
      sideNotes.push({ tag: closeTag, content: beforeClose.trim() });
      cursor = orphanClose.index + orphanClose[0].length;
    }
  }

  while (cursor < input.length) {
    WIDGET_OPEN_TAG_RE.lastIndex = cursor;
    const openMatch = WIDGET_OPEN_TAG_RE.exec(input);
    if (!openMatch) {
      prose += input.slice(cursor);
      break;
    }

    const openStart = openMatch.index;
    const openEnd = openStart + openMatch[0].length;
    const tag = (openMatch[1] ?? '').toLowerCase();
    prose += input.slice(cursor, openStart);

    if (!WIDGET_TAG_SET.has(tag)) {
      prose += openMatch[0];
      cursor = openEnd;
      continue;
    }

    // Self-closing tag (e.g. `<scene_status />`): strip tag only, never swallow following prose.
    if (/\/\s*>$/.test(openMatch[0])) {
      sideNotes.push({ tag, content: '' });
      cursor = openEnd;
      continue;
    }

    // Depth-counted scan for matching closing tag to handle nested same-name tags cleanly.
    const pairRe = new RegExp(`<(\\/?)${tag}(?:\\s[^>]*)?>`, 'gi');
    pairRe.lastIndex = openEnd;
    let depth = 1;
    let closeMatch: RegExpExecArray | null = null;
    while (depth > 0) {
      const m = pairRe.exec(input);
      if (!m) break;
      if (m[1] === '/') {
        depth -= 1;
        if (depth === 0) closeMatch = m;
      } else if (!/\/\s*>$/.test(m[0])) {
        depth += 1;
      }
    }

    if (closeMatch) {
      const inner = input.slice(openEnd, closeMatch.index).trim();
      sideNotes.push({ tag, content: inner });
      cursor = closeMatch.index + closeMatch[0].length;
      continue;
    }

    // Unclosed tag fault tolerance: strip trailing widget only when prose precedes it.
    if (prose.trim().length > 0) {
      WIDGET_OPEN_TAG_RE.lastIndex = openEnd;
      const nextOpen = WIDGET_OPEN_TAG_RE.exec(input);
      const tailEnd = nextOpen ? nextOpen.index : input.length;
      const inner = input.slice(openEnd, tailEnd).trim();
      sideNotes.push({ tag, content: inner, unclosed: true });
      cursor = tailEnd;
      continue;
    }

    cursor = openEnd;
  }

  return { text: prose, sideNotes };
}

function normalizeCleanProse(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Safely unwrap `<content>...</content>` prose wrappers used by community presets
 * while strictly falling back to the pre-unwrap text if unwrapping yields empty output.
 */
function unwrapSafeContentTag(text: string): string {
  if (!/<\/?content(?:\s|>)/i.test(text)) return text;
  CONTENT_WRAPPER_BLOCK_RE.lastIndex = 0;
  const extractedBlocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = CONTENT_WRAPPER_BLOCK_RE.exec(text)) !== null) {
    const inner = (match[1] ?? '').trim();
    if (inner) extractedBlocks.push(inner);
  }
  if (extractedBlocks.length > 0) {
    const outside = text.replace(CONTENT_WRAPPER_BLOCK_RE, '').trim();
    const candidate =
      outside.length === 0
        ? extractedBlocks.join('\n\n')
        : text.replace(/<\/?content(?:\s[^>]*)?>/gi, '').trim();
    return candidate.length > 0 ? candidate : text;
  }
  const stripped = text.replace(CONTENT_OPEN_ONLY_RE, '').replace(CONTENT_CLOSE_ONLY_RE, '').trim();
  return stripped.length > 0 ? stripped : text;
}

function tryUnwrapJsonFallback(text: string): {
  title?: string;
  text: string;
  candidateTitles?: string[];
  chapterId?: string;
  wordCount?: number;
} | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('```')) return null;
  try {
    const extracted = extractJson(trimmed);
    const parsed = JSON.parse(extracted) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.text !== 'string') return null;
    const candidateTitles = Array.isArray(rec.candidateTitles)
      ? rec.candidateTitles
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : undefined;
    const parsedWordCount =
      typeof rec.wordCount === 'number' && Number.isFinite(rec.wordCount)
        ? rec.wordCount
        : typeof rec.wordCount === 'string' && /^\d+$/.test(rec.wordCount.trim())
          ? Number(rec.wordCount.trim())
          : undefined;
    return {
      text: rec.text,
      ...(typeof rec.title === 'string' && rec.title.trim().length > 0
        ? { title: rec.title.trim() }
        : {}),
      ...(candidateTitles && candidateTitles.length > 0 ? { candidateTitles } : {}),
      ...(typeof rec.chapterId === 'string' && rec.chapterId.trim().length > 0
        ? { chapterId: rec.chapterId.trim() }
        : {}),
      ...(parsedWordCount !== undefined ? { wordCount: parsedWordCount } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Parse writer Phase 2 pure-prose direct output (RFC §5.3):
 * 1. Strips `<DRAFT_READY>` stop marker and non-prose widgets (`<think>`, `<thinking>`, `<scene_status>`,
 *    `<mini_theater>`, `<ta_choices>`) into `sideNotes[]` with case-insensitive & unclosed-tail tolerance.
 * 2. Gracefully unwraps legacy JSON `{ title, text, ... }` if the model still replied in JSON.
 * 3. Extracts optional first-line `# 章节标题` into `title` and returns clean chapter prose.
 */
export function parsePureProsePhase2Output(rawText: string): ParsedPureProsePhase2Output {
  const preStripped = rawText.replace(DRAFT_READY_TRAILER_RE, '');
  const outerStripped = stripNonProseWidgets(preStripped);
  const proseWithoutStopMarker = outerStripped.text.replace(DRAFT_READY_TRAILER_RE, '');
  const sideNotes: TavernPureProseSideNote[] = [...outerStripped.sideNotes];

  const jsonFallback = tryUnwrapJsonFallback(proseWithoutStopMarker);
  if (jsonFallback) {
    const innerStripped = stripNonProseWidgets(jsonFallback.text);
    sideNotes.push(...innerStripped.sideNotes);
    const unwrappedInner = unwrapSafeContentTag(
      innerStripped.text.replace(DRAFT_READY_TRAILER_RE, ''),
    );
    const cleanProse = normalizeCleanProse(unwrappedInner);
    return {
      cleanProse,
      ...(jsonFallback.title ? { title: jsonFallback.title } : {}),
      sideNotes,
      extractedFromJson: true,
      ...(jsonFallback.candidateTitles ? { candidateTitles: jsonFallback.candidateTitles } : {}),
      ...(jsonFallback.chapterId ? { chapterId: jsonFallback.chapterId } : {}),
      ...(jsonFallback.wordCount !== undefined ? { wordCount: jsonFallback.wordCount } : {}),
    };
  }

  let body = unwrapSafeContentTag(proseWithoutStopMarker.replace(/\r\n/g, '\n').trim());
  const postUnwrapStripped = stripNonProseWidgets(body);
  if (postUnwrapStripped.sideNotes.length > 0 && postUnwrapStripped.text.trim().length > 0) {
    sideNotes.push(...postUnwrapStripped.sideNotes);
    body = postUnwrapStripped.text.trim();
  }
  let title: string | undefined;

  const lines = body.split('\n');
  const firstLine = lines[0]?.trim() ?? '';
  const headingMatch = /^#\s+(.+?)\s*$/.exec(firstLine);
  if (headingMatch && headingMatch[1]) {
    title = headingMatch[1].trim();
    body = lines.slice(1).join('\n');
  }

  return {
    cleanProse: normalizeCleanProse(body),
    ...(title ? { title } : {}),
    sideNotes,
  };
}

/** Build Phase 2 pure-prose direct output format instructions (preserving Phase 1 / Phase 2.5 protocols). */
export function buildPureProsePhase2FormatLines(stopMarker: string): string[] {
  return [
    '- **纯正文直出协议（禁止包裹 JSON 或 Markdown 代码围栏）**：直接输出本章完整文学正文；如需指定章名，可在首行单独写 `# 章节标题` 后空一行开始正文（不写则自动沿用任务卡章名），无需转义引号或构造 JSON 对象。',
    `- 写完正文后另起一行单独写 ${stopMarker}。`,
  ];
}

/** Replace conflicting JSON format tail directive inside rendered writer prefix when pure-prose Phase 2 is active. */
export function rewritePureProseOutputDirectiveInPrefix(renderedPrefix: string): string {
  if (renderedPrefix.includes(DRAFT_JSON_DIRECTIVE_LINE)) {
    return renderedPrefix.replace(DRAFT_JSON_DIRECTIVE_LINE, PURE_PROSE_DIRECTIVE_LINE);
  }
  return renderedPrefix;
}

/** Build Phase 2 retry prompt for pure-prose direct output mode. */
export function buildPureProseDraftRetryPrompt(errorMessage: string, stopMarker: string): string {
  return [
    `你上次的正文输出未解析出有效章节正文（原因：${errorMessage}）。`,
    `请直接输出完整干净的章节纯正文（可选首行 \`# 章节标题\`，无需 JSON 包装或解释文字），写完后另起一行单独写 ${stopMarker}。`,
  ].join('\n');
}
