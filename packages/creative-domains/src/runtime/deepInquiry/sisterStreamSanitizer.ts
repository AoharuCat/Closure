/** Streaming sanitizer, full-text stripper & parser for Sister read-only tool-call markup. */

const XML_OPEN_PREFIX = '<sister_tool_call';
const XML_CLOSE_PREFIX = '</sister_tool_call';
const XML_CLOSE_RE = /<\/sister_tool_call\s*>/i;
const XML_TAG_BLOCK_RE =
  /<sister_tool_call(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>\s*([\s\S]*?)\s*<\/sister_tool_call\s*>/gi;
const PROTOCOL_JSON_KEYS = ['"sisterToolCalls"', '"toolCall"'] as const;

export interface SisterToolCallRequest {
  readonly tool: string;
  readonly args: Record<string, unknown>;
}
export interface SisterStreamSanitizer {
  push(chunk: string): string;
  flush(): string;
  reset(): void;
}

function classifyProtocolJsonPrefix(buf: string): 'match' | 'prefix' | 'mismatch' {
  const rest = buf.slice(1).trimStart();
  if (!rest) return 'prefix';
  if (rest[0] !== '"') return 'mismatch';
  for (const key of PROTOCOL_JSON_KEYS) {
    if (rest.length < key.length) {
      if (key.startsWith(rest)) return 'prefix';
    } else if (rest.startsWith(key)) {
      const after = rest.slice(key.length).trimStart();
      return !after ? 'prefix' : after[0] === ':' ? 'match' : 'mismatch';
    }
  }
  return 'mismatch';
}

function classifyFencedPrefix(buf: string): number | 'prefix' | 'mismatch' {
  const nl = buf.indexOf('\n');
  if (nl === -1) {
    const hdr = buf.slice(3).replace(/\r$/, '').trim().toLowerCase();
    return (hdr === '' || 'json'.startsWith(hdr)) && buf.length <= 24 ? 'prefix' : 'mismatch';
  }
  const info = buf.slice(3, nl).trim().toLowerCase();
  if (info !== '' && info !== 'json') return 'mismatch';
  const trimmed = buf.slice(nl + 1).trimStart();
  if (!trimmed) return buf.length <= 64 ? 'prefix' : 'mismatch';
  if (trimmed[0] !== '{') return 'mismatch';
  const cls = classifyProtocolJsonPrefix(trimmed);
  return cls === 'match' ? buf.length - trimmed.length : cls;
}

function isPartialProtocolJsonTail(buf: string): boolean {
  const b = buf.indexOf('{');
  const rest = b >= 0 ? buf.slice(b + 1).trimStart() : '';
  const keyPart = rest.startsWith('"') ? rest.slice(1) : '';
  return (
    keyPart.length >= 4 &&
    PROTOCOL_JSON_KEYS.some((k) => k.slice(1).startsWith(keyPart) || rest.startsWith(k))
  );
}

function advanceJsonBraces(
  text: string,
  startIdx: number,
  t: { depth: number; inString: boolean; escaped: boolean },
): number {
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (t.inString) {
      if (t.escaped) t.escaped = false;
      else if (ch === '\\') t.escaped = true;
      else if (ch === '"') t.inString = false;
    } else if (ch === '"') t.inString = true;
    else if (ch === '{') t.depth += 1;
    else if (ch === '}' && --t.depth === 0) return i + 1;
  }
  return -1;
}

export function createSisterStreamSanitizer(): SisterStreamSanitizer {
  let state = 'normal';
  let buf = '';
  let atLineStart = true;
  let openTagQuote: '"' | "'" | null = null;
  let jsonFenced = false;
  let jsonTracker = { depth: 0, inString: false, escaped: false };
  const reset = (): void => {
    [state, buf, atLineStart, openTagQuote, jsonFenced] = ['normal', '', true, null, false];
    jsonTracker = { depth: 0, inString: false, escaped: false };
  };
  const emitChar = (ch: string, out: string[]): void => {
    out.push(ch);
    if (ch === '\n') atLineStart = true;
    else if (ch !== ' ' && ch !== '\t' && ch !== '\r') atLineStart = false;
  };
  const push = (chunk: string): string => {
    if (!chunk) return '';
    const out: string[] = [];
    let input = chunk;
    let i = 0;
    const resume = (next: string, rem: string): void => {
      [state, buf] = [next, ''];
      if (rem) [input, i] = [rem + input.slice(i), 0];
    };
    const refeed = (head: string, rem: string): void => {
      for (const ch of head) emitChar(ch, out);
      resume('normal', rem);
    };
    const enterJson = (startIdx: number, fenced: boolean): void => {
      jsonFenced = fenced;
      jsonTracker = { depth: 0, inString: false, escaped: false };
      const end = advanceJsonBraces(buf, startIdx, jsonTracker);
      if (end !== -1) resume(fenced ? 'fence-close' : 'normal', buf.slice(end));
      else [state, buf] = ['json-body', ''];
    };

    while (i < input.length) {
      if (state === 'normal') {
        const ch = input[i++]!;
        if (ch === '<') [state, buf] = ['cand-xml', '<'];
        else if (ch === '{') [state, buf] = ['cand-json', '{'];
        else if (ch === '`' && atLineStart) [state, buf] = ['cand-fence', '`'];
        else emitChar(ch, out);
      } else if (state === 'cand-xml') {
        buf += input[i++]!;
        const lo = buf.toLowerCase();
        if (lo.startsWith('</')) {
          if (lo.length <= XML_CLOSE_PREFIX.length) {
            if (!XML_CLOSE_PREFIX.startsWith(lo)) refeed('<', buf.slice(1));
          } else {
            const tail = lo.slice(XML_CLOSE_PREFIX.length);
            if (tail.endsWith('>') && /^\s*>$/.test(tail)) [state, buf] = ['normal', ''];
            else if (!/^\s+$/.test(tail) || tail.length > 16) refeed('<', buf.slice(1));
          }
        } else if (lo.length <= XML_OPEN_PREFIX.length) {
          if (!XML_OPEN_PREFIX.startsWith(lo)) refeed('<', buf.slice(1));
        } else {
          const b = buf[XML_OPEN_PREFIX.length]!;
          if (/[a-z0-9_-]/i.test(b)) refeed('<', buf.slice(1));
          else if (b === '>' || b === '{') [state, buf] = ['xml-body', ''];
          else [state, openTagQuote, buf] = ['xml-open', null, b];
        }
      } else if (state === 'xml-open') {
        const ch = input[i++]!;
        if (openTagQuote) [openTagQuote, buf] = [ch === openTagQuote ? null : openTagQuote, ch];
        else if (ch === '"' || ch === "'") [openTagQuote, buf] = [ch, ch];
        else if (ch === '>') [state, buf] = [buf.endsWith('/') ? 'normal' : 'xml-body', ''];
        else buf = ch;
      } else if (state === 'xml-body') {
        buf += input.slice(i);
        i = input.length;
        const m = XML_CLOSE_RE.exec(buf);
        if (m) resume('normal', buf.slice(m.index + m[0].length));
        else {
          const lt = buf.lastIndexOf('<');
          buf = lt >= 0 ? buf.slice(Math.max(lt, buf.length - 64)) : '';
        }
      } else if (state === 'cand-json') {
        buf += input[i++]!;
        const cls = classifyProtocolJsonPrefix(buf);
        if (cls === 'mismatch') refeed('{', buf.slice(1));
        else if (cls === 'match') enterJson(0, false);
      } else if (state === 'cand-fence') {
        buf += input[i++]!;
        if (buf.length <= 3) {
          if (buf[buf.length - 1] !== '`') refeed(buf[0]!, buf.slice(1));
        } else {
          const cls = classifyFencedPrefix(buf);
          if (cls === 'mismatch') refeed('```', buf.slice(3));
          else if (typeof cls === 'number') enterJson(cls, true);
        }
      } else if (state === 'json-body') {
        const end = advanceJsonBraces(input, i, jsonTracker);
        if (end === -1) i = input.length;
        else [i, state, buf] = [end, jsonFenced ? 'fence-close' : 'normal', ''];
      } else {
        buf += input[i++]!;
        const trimmed = buf.trimStart();
        if (!trimmed || (trimmed.length < 3 && '`'.repeat(trimmed.length) === trimmed)) continue;
        if (trimmed.startsWith('```')) {
          const nl = trimmed.indexOf('\n');
          if (nl === -1 && trimmed.length < 16 && /^```[ \t\r]*$/.test(trimmed)) continue;
          resume('normal', nl !== -1 ? trimmed.slice(nl + 1) : trimmed.slice(3));
        } else resume('normal', buf);
      }
    }
    return out.join('');
  };

  const flush = (): string => {
    const keep =
      (state === 'cand-xml' && buf.length < 4) ||
      ((state === 'cand-json' || state === 'cand-fence') && !isPartialProtocolJsonTail(buf));
    const tail = keep ? buf : '';
    reset();
    return tail;
  };
  return { push, flush, reset };
}
export function stripSisterToolCallMarkup(text: string): string {
  if (!text) return '';
  const s = createSisterStreamSanitizer();
  return (s.push(text) + s.flush()).replace(/\n{3,}/g, '\n\n').trim();
}
function collectCalls(raw: unknown, out: SisterToolCallRequest[]): void {
  if (!raw || typeof raw !== 'object') return;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.sisterToolCalls)) {
    for (const x of r.sisterToolCalls) collectCalls(x, out);
    return;
  }
  if (r.toolCall && typeof r.toolCall === 'object') return collectCalls(r.toolCall, out);
  const rawName = typeof r.tool === 'string' ? r.tool : typeof r.name === 'string' ? r.name : '';
  const tool = rawName.trim();
  if (!tool) return;
  const a = r.args ?? r.arguments;
  const args =
    a && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
  out.push({ tool, args });
}
function tryParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export function parseSisterToolCalls(text: string): SisterToolCallRequest[] {
  const calls: SisterToolCallRequest[] = [];
  if (!text.trim()) return calls;
  XML_TAG_BLOCK_RE.lastIndex = 0;
  for (let m = XML_TAG_BLOCK_RE.exec(text); m; m = XML_TAG_BLOCK_RE.exec(text)) {
    if (m[1]?.trim()) collectCalls(tryParseJson(m[1].trim()), calls);
  }
  if (calls.length > 0) return calls.slice(0, 4);
  let pos = text.indexOf('{');
  while (pos >= 0 && calls.length < 4) {
    if (classifyProtocolJsonPrefix(text.slice(pos, pos + 64)) === 'match') {
      const end = advanceJsonBraces(text, pos, { depth: 0, inString: false, escaped: false });
      if (end <= pos) break;
      collectCalls(tryParseJson(text.slice(pos, end)), calls);
      pos = text.indexOf('{', end);
      continue;
    }
    pos = text.indexOf('{', pos + 1);
  }
  return calls.slice(0, 4);
}
