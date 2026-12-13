import { randomBytes } from 'node:crypto';
import { logger } from '../logger';

export interface ResolveDeferredOutletsOptions {
  readonly outlets?: Readonly<Record<string, string | readonly string[]>>;
  readonly joinSeparator?: string;
  readonly maxDepth?: number;
}
export type RenderTemplateOptions = ResolveDeferredOutletsOptions;

const OUTLET_OPEN_RE = /\{\{#outlet::?([^{}\r\n]+?)\}\}/g;
const OUTLET_CLOSE_RE = /\{\{\/outlet(?:::?[^{}\r\n]*?)?\}\}/g;
const OUTLET_SLOT_RE = /\{\{outlet::?([^{}\r\n]+?)\}\}/g;
const OUTLET_FAST_HINT = 'outlet';
const MAX_OUTLET_DEPTH_HARD_CAP = 2;

function appendOutletChunk(map: Map<string, string[]>, name: string, chunk: string): void {
  const key = name.trim();
  if (!key || !chunk) return;
  const existing = map.get(key);
  if (existing) existing.push(chunk);
  else map.set(key, [chunk]);
}

function extractTopLevelOutletBlocks(
  text: string,
  collected: Map<string, string[]>,
): { stripped: string; foundBlocks: boolean } {
  if (!text.includes('{{#outlet:')) return { stripped: text, foundBlocks: false };
  const tokens: Array<{ kind: 'open' | 'close'; start: number; end: number; name?: string }> = [];
  OUTLET_OPEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = OUTLET_OPEN_RE.exec(text)) !== null) {
    tokens.push({ kind: 'open', start: m.index, end: m.index + m[0].length, name: m[1] });
  }
  if (tokens.length === 0) return { stripped: text, foundBlocks: false };
  OUTLET_CLOSE_RE.lastIndex = 0;
  while ((m = OUTLET_CLOSE_RE.exec(text)) !== null) {
    tokens.push({ kind: 'close', start: m.index, end: m.index + m[0].length });
  }
  tokens.sort((a, b) => a.start - b.start);

  const out: string[] = [];
  let cursor = 0;
  let depth = 0;
  let blockStart = -1;
  let bodyStart = -1;
  let blockName = '';
  let foundBlocks = false;
  for (const tok of tokens) {
    if (tok.kind === 'open') {
      if (depth === 0) {
        blockStart = tok.start;
        bodyStart = tok.end;
        blockName = tok.name ?? '';
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && blockStart >= 0) {
        out.push(text.slice(cursor, blockStart));
        appendOutletChunk(collected, blockName, text.slice(bodyStart, tok.start));
        cursor = tok.end;
        blockStart = -1;
        foundBlocks = true;
      }
    }
  }
  if (!foundBlocks) return { stripped: text, foundBlocks: false };
  out.push(text.slice(cursor));
  return { stripped: out.join(''), foundBlocks: true };
}

function createUniqueSentinelPrefix(text: string): string {
  for (;;) {
    const prefix = `\u0000__CLOSURE_OUTLET_${randomBytes(12).toString('hex')}_`;
    if (!text.includes(prefix)) return prefix;
  }
}

/** Two-phase deferred Outlet compiler with per-call random-nonce sentinels and maxDepth <= 2 cap. */
export function resolveDeferredOutlets(
  text: string,
  options?: ResolveDeferredOutletsOptions,
): string {
  const external = options?.outlets;
  const hasExternal = Boolean(external && Object.keys(external).length > 0);
  if (!hasExternal && !text.includes(OUTLET_FAST_HINT)) return text;

  const sep = options?.joinSeparator ?? '\n';
  const rawMax = options?.maxDepth;
  const maxDepth =
    typeof rawMax === 'number' && Number.isFinite(rawMax)
      ? Math.max(1, Math.min(MAX_OUTLET_DEPTH_HARD_CAP, Math.floor(rawMax)))
      : MAX_OUTLET_DEPTH_HARD_CAP;

  const collected = new Map<string, string[]>();
  if (external) {
    for (const [name, value] of Object.entries(external)) {
      if (typeof value === 'string') appendOutletChunk(collected, name, value);
      else if (Array.isArray(value)) {
        for (const chunk of value)
          if (typeof chunk === 'string') appendOutletChunk(collected, name, chunk);
      }
    }
  }

  let current = text;
  const sentinelPrefix = createUniqueSentinelPrefix(text);
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const { stripped, foundBlocks } = extractTopLevelOutletBlocks(current, collected);
    const slotNames: string[] = [];
    const sentinelized = stripped.replace(OUTLET_SLOT_RE, (_full, rawName: string) => {
      const idx = slotNames.length;
      slotNames.push(rawName.trim());
      return `${sentinelPrefix}${idx}__\u0000`;
    });
    if (!foundBlocks && slotNames.length === 0) return stripped;

    let filled = sentinelized;
    for (let i = 0; i < slotNames.length; i += 1) {
      const chunks = collected.get(slotNames[i]!);
      filled = filled
        .split(`${sentinelPrefix}${i}__\u0000`)
        .join(chunks?.length ? chunks.join(sep) : '');
    }
    current = filled;
    if (!current.includes('{{outlet:') && !current.includes('{{#outlet:')) return current;
  }
  const { stripped } = extractTopLevelOutletBlocks(current, new Map());
  return stripped.replace(OUTLET_SLOT_RE, '');
}

/** Renders `{{var}}` placeholders (zero-overhead fast path without outlets) + two-phase deferred Outlets. */
export function renderTemplate(
  template: string,
  vars: Record<string, string>,
  options?: RenderTemplateOptions,
): string {
  const rendered = template.replace(/\{\{(\w+)\}\}/g, (_full, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key] ?? '';
    logger.warn({ key }, 'renderTemplate: missing var replaced with empty string');
    return '';
  });
  if (!options?.outlets && !rendered.includes(OUTLET_FAST_HINT)) return rendered;
  return resolveDeferredOutlets(rendered, options);
}
