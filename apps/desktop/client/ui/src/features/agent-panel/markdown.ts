/**
 * MD 渲染单源已提升 `shared/utils/markdown.ts`（dogfood R3 U1——拆书报告消费跨 feature
 * 复用，跨 feature import 先例转正）。此处 re-export 保持既有消费面零改动
 * （AgentMessageItem / DispatchDraftCard），并附加流式活跃块行尾锚点与柔和弹出注入工具。
 *
 * Sanitize 语义随迁：agent/tool/file content 会到达 renderer（其持有 fs/git 写工具的 IPC
 * 访问权），原始模型输出绝不能作为 HTML 直接执行。
 */
export {
  renderMarkdown,
  renderAgentMessageMarkdown,
  sanitizeAgentDisplayContent,
  splitStreamingMarkdownBlocks,
  closeIncompleteMarkdownForStream,
} from '../../shared/utils/markdown';

const VOID_HTML_TAGS = new Set([
  'AREA',
  'BASE',
  'BR',
  'COL',
  'EMBED',
  'HR',
  'IMG',
  'INPUT',
  'LINK',
  'META',
  'PARAM',
  'SOURCE',
  'TRACK',
  'WBR',
]);

const RCDATA_OR_NON_INLINE_HTML_TAGS = new Set(['TEXTAREA', 'OPTION', 'SELECT', 'STYLE', 'TITLE']);

const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

function isAtomicTrailingElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  if (VOID_HTML_TAGS.has(tag) || RCDATA_OR_NON_INLINE_HTML_TAGS.has(tag)) {
    return true;
  }
  return Boolean(el.namespaceURI && el.namespaceURI !== XHTML_NAMESPACE);
}

function isWhitespaceOnlyTextNode(node: Node): boolean {
  return node.nodeType === 3 && (node.nodeValue ?? '').trim().length === 0;
}

function findDeepestTrailingNode(root: ParentNode): Node | null {
  let current: Node | null = root;
  while (current) {
    const children: NodeListOf<ChildNode> = current.childNodes;
    if (!children || children.length === 0) return current;
    let picked: ChildNode | null = null;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child: ChildNode | undefined = children[i];
      if (!child) continue;
      if (isWhitespaceOnlyTextNode(child)) continue;
      picked = child;
      break;
    }
    if (!picked) {
      // All children are whitespace text nodes (e.g. an empty cell or blank paragraph).
      return current;
    }
    if (picked.nodeType === 3) return picked;
    if (picked.nodeType === 1) {
      const el = picked as Element;
      const tag = el.tagName.toUpperCase();
      if (isAtomicTrailingElement(el)) return el;
      // For table rows, prefer the last non-empty cell so trailing empty placeholder cells don't misplace caret.
      if (tag === 'TR') {
        const cells: Element[] = Array.from(el.children);
        let nonEmptyCell: Element | null = null;
        for (let i = cells.length - 1; i >= 0; i -= 1) {
          if ((cells[i]?.textContent ?? '').trim().length > 0) {
            nonEmptyCell = cells[i]!;
            break;
          }
        }
        current = nonEmptyCell ?? cells[cells.length - 1] ?? el;
        continue;
      }
      current = el;
      continue;
    }
    return picked;
  }
  return null;
}

export interface ActiveFreshSpanSpec {
  text: string;
  elapsedMs: number;
  bornAt: number;
  withSpark?: boolean;
}

const STREAM_REVEAL_BASE_DELAY_MS = 20;
const TRAILING_CLOSING_TAGS_RE = /^(?:\s|<\/[a-zA-Z][a-zA-Z0-9-]*>)*$/;

function createCaretAnchorElement(): HTMLSpanElement {
  const anchor = document.createElement('span');
  anchor.setAttribute('data-stream-caret-anchor', 'true');
  anchor.setAttribute('aria-hidden', 'true');
  anchor.className = 'closure-stream-caret-anchor';
  return anchor;
}

function createFreshChunkElement(
  text: string,
  bornAt: number,
  elapsedMs: number,
  useRevealMask: boolean,
): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = useRevealMask
    ? 'stream-chunk closure-stream-reveal is-fresh'
    : 'stream-chunk is-fresh';
  span.setAttribute('data-born-at', String(Math.round(bornAt)));
  const delayMs = Math.round(STREAM_REVEAL_BASE_DELAY_MS - Math.max(0, elapsedMs));
  span.style.setProperty('--closure-reveal-delay', `${delayMs}ms`);
  span.style.animationDelay = `${delayMs}ms`;
  span.textContent = text;
  return span;
}

function createSparkElement(bornAt: number, elapsedMs: number): HTMLSpanElement {
  const spark = document.createElement('span');
  spark.className = 'closure-stream-spark';
  spark.setAttribute('aria-hidden', 'true');
  spark.setAttribute('data-born-at', String(Math.round(bornAt)));
  const delayMs = Math.round(STREAM_REVEAL_BASE_DELAY_MS - Math.max(0, elapsedMs));
  spark.style.setProperty('--closure-reveal-delay', `${delayMs}ms`);
  spark.style.animationDelay = `${delayMs}ms`;
  return spark;
}

/**
 * Proves whether `nextHtml` differs from `prevHtml` solely by appending plain
 * text (no HTML tags, entities, or newlines) directly into the deepest trailing
 * text node. When non-null, callers can safely append a fresh `.closure-stream-reveal`
 * span in place without destroying existing DOM nodes or restarting animations.
 */
export function extractPureTrailingTextAppend(prevHtml: string, nextHtml: string): string | null {
  if (!prevHtml || !nextHtml || nextHtml.length <= prevHtml.length) return null;
  let diffIdx = 0;
  const minLen = prevHtml.length;
  while (diffIdx < minLen && prevHtml.charCodeAt(diffIdx) === nextHtml.charCodeAt(diffIdx)) {
    diffIdx += 1;
  }
  if (diffIdx === 0 || diffIdx >= minLen) return null;
  // Must be appending inside an existing text node (not right after a closing/opening tag `>`).
  if (prevHtml.charCodeAt(diffIdx - 1) === 62 /* '>' */) return null;
  const prevSuffix = prevHtml.slice(diffIdx);
  if (!TRAILING_CLOSING_TAGS_RE.test(prevSuffix)) return null;
  const insertedLen = nextHtml.length - prevHtml.length;
  if (insertedLen <= 0) return null;
  if (nextHtml.slice(diffIdx + insertedLen) !== prevSuffix) return null;
  const inserted = nextHtml.slice(diffIdx, diffIdx + insertedLen);
  if (/[<>&\r\n]/.test(inserted)) return null;
  return inserted;
}

/**
 * Snapshot currently playing `.stream-chunk.is-fresh` spans from a live active block
 * container before a Markdown structural rebuild so they can resume seamlessly via
 * negative `animation-delay`.
 */
export function snapshotLiveFreshSpans(
  container: HTMLElement,
  now: number,
  lifetimeMs: number,
): ActiveFreshSpanSpec[] {
  if (lifetimeMs <= 0) return [];
  const spans = container.querySelectorAll<HTMLElement>('.stream-chunk.is-fresh');
  const out: ActiveFreshSpanSpec[] = [];
  for (const span of spans) {
    const text = span.textContent ?? '';
    if (!text) continue;
    const rawBorn = Number(span.getAttribute('data-born-at'));
    const bornAt = Number.isFinite(rawBorn) ? rawBorn : now;
    const elapsedMs = Math.max(0, now - bornAt);
    if (elapsedMs >= lifetimeMs) continue;
    out.push({ text, bornAt, elapsedMs });
  }
  return out;
}

/**
 * Replace expired (or over-cap) `.stream-chunk.is-fresh` spans in place with plain
 * text nodes and remove expired `.closure-stream-spark` markers.
 */
export function pruneSettledStreamSpans(
  container: HTMLElement,
  now: number,
  lifetimeMs: number,
  maxFresh: number,
): number {
  const spans = Array.from(container.querySelectorAll<HTMLElement>('.stream-chunk.is-fresh'));
  const overflowCount = Math.max(0, spans.length - maxFresh);
  let nextExpiryMs = Number.POSITIVE_INFINITY;

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    const rawBorn = Number(span.getAttribute('data-born-at'));
    const bornAt = Number.isFinite(rawBorn) ? rawBorn : now;
    const expired = i < overflowCount || now - bornAt >= lifetimeMs;
    if (expired) {
      const parent = span.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(span.textContent ?? ''), span);
      }
    } else {
      const remaining = bornAt + lifetimeMs - now;
      if (remaining < nextExpiryMs) nextExpiryMs = remaining;
    }
  }

  const sparks = Array.from(container.querySelectorAll<HTMLElement>('.closure-stream-spark'));
  const sparkLifeMs = Math.max(lifetimeMs, 520);
  for (const spark of sparks) {
    const rawBorn = Number(spark.getAttribute('data-born-at'));
    const bornAt = Number.isFinite(rawBorn) ? rawBorn : now;
    if (now - bornAt >= sparkLifeMs) {
      spark.remove();
    } else {
      const remaining = bornAt + sparkLifeMs - now;
      if (remaining < nextExpiryMs) nextExpiryMs = remaining;
    }
  }

  return Number.isFinite(nextExpiryMs) ? Math.max(16, Math.ceil(nextExpiryMs)) : 0;
}

/**
 * Toggle `[data-stream-caret-anchor="true"]` in place without rebuilding block HTML.
 */
export function syncCaretAnchorInPlace(container: HTMLElement, includeCaretAnchor: boolean): void {
  const existing = container.querySelector<HTMLElement>('[data-stream-caret-anchor="true"]');
  if (!includeCaretAnchor) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const target = findDeepestTrailingNode(container);
  const anchor = createCaretAnchorElement();
  if (!target || target === container) {
    container.appendChild(anchor);
    return;
  }
  if (target.nodeType === 3) {
    const parent = target.parentNode;
    if (!parent) {
      container.appendChild(anchor);
      return;
    }
    const raw = target.nodeValue ?? '';
    const isCodeText =
      parent.nodeType === 1 && (parent as Element).tagName.toUpperCase() === 'CODE';
    if (isCodeText && raw.endsWith('\n') && raw.length > 1) {
      target.nodeValue = raw.slice(0, -1);
      parent.insertBefore(anchor, target.nextSibling);
      parent.insertBefore(document.createTextNode('\n'), anchor.nextSibling);
    } else {
      parent.insertBefore(anchor, target.nextSibling);
    }
    return;
  }
  if (target.nodeType === 1) {
    const el = target as Element;
    if (isAtomicTrailingElement(el)) {
      el.parentNode?.insertBefore(anchor, el.nextSibling);
    } else {
      el.appendChild(anchor);
    }
  }
}

/**
 * Append plain trailing text directly into the live active block DOM right before
 * the caret anchor (or deepest trailing node), preserving every already-playing
 * `.closure-stream-reveal` span completely untouched.
 */
export function appendActiveStreamTextInPlace(
  container: HTMLElement,
  options: {
    text: string;
    now: number;
    animate: boolean;
    useRevealMask: boolean;
    withSpark: boolean;
    includeCaretAnchor: boolean;
  },
): boolean {
  const { text, now, animate, useRevealMask, withSpark, includeCaretAnchor } = options;
  if (!text) return true;

  const anchor = container.querySelector<HTMLElement>('[data-stream-caret-anchor="true"]');
  const frag = document.createDocumentFragment();
  if (animate) {
    frag.appendChild(createFreshChunkElement(text, now, 0, useRevealMask));
    if (withSpark) {
      frag.appendChild(createSparkElement(now, 0));
    }
  } else {
    frag.appendChild(document.createTextNode(text));
  }

  if (anchor && anchor.parentNode) {
    anchor.parentNode.insertBefore(frag, anchor);
    if (!includeCaretAnchor) anchor.remove();
    return true;
  }

  const target = findDeepestTrailingNode(container);
  if (!target || target === container) return false;

  if (target.nodeType === 3) {
    const parent = target.parentNode;
    if (!parent) return false;
    const raw = target.nodeValue ?? '';
    const isCodeText =
      parent.nodeType === 1 && (parent as Element).tagName.toUpperCase() === 'CODE';
    const hasTrailingCodeNewline = isCodeText && raw.endsWith('\n') && raw.length > 1;
    if (hasTrailingCodeNewline) {
      target.nodeValue = raw.slice(0, -1);
      const nextSib = target.nextSibling;
      parent.insertBefore(frag, nextSib);
      if (includeCaretAnchor) parent.insertBefore(createCaretAnchorElement(), nextSib);
      parent.insertBefore(document.createTextNode('\n'), nextSib);
    } else {
      const nextSib = target.nextSibling;
      parent.insertBefore(frag, nextSib);
      if (includeCaretAnchor) parent.insertBefore(createCaretAnchorElement(), nextSib);
    }
    return true;
  }

  if (target.nodeType === 1) {
    const el = target as Element;
    if (isAtomicTrailingElement(el)) return false;
    el.appendChild(frag);
    if (includeCaretAnchor) el.appendChild(createCaretAnchorElement());
    return true;
  }

  return false;
}

/**
 * Injects an inline zero-width caret anchor (`<span data-stream-caret-anchor="true" />`)
 * at the exact trailing inline insertion point of an already-DOMPurify-sanitized active
 * markdown block HTML, and optionally wraps the newest trailing characters/spans in
 * `<span class="stream-chunk closure-stream-reveal is-fresh">` for L->R emergence
 * (including seamless negative `animation-delay` resume across structural rebuilds).
 *
 * Strictly preserves `textContent`, never creates an extra line after paragraphs/lists/tables,
 * and inserts before marked's synthetic trailing `\n` inside `<pre><code>` blocks.
 */
export function injectActiveBlockStreamAnchor(
  sanitizedHtml: string,
  options: {
    includeCaretAnchor: boolean;
    freshTailChars?: number;
    freshSpans?: readonly ActiveFreshSpanSpec[];
    useRevealMask?: boolean;
  },
): string {
  if (!sanitizedHtml || typeof document === 'undefined') return sanitizedHtml;
  const freshTailChars = Math.max(0, Math.floor(options.freshTailChars ?? 0));
  const freshSpans = options.freshSpans ?? [];
  const useRevealMask = options.useRevealMask !== false;
  if (!options.includeCaretAnchor && freshTailChars === 0 && freshSpans.length === 0) {
    return sanitizedHtml;
  }

  const tpl = document.createElement('template');
  tpl.innerHTML = sanitizedHtml;

  const anchor = options.includeCaretAnchor ? createCaretAnchorElement() : null;

  const target = findDeepestTrailingNode(tpl.content);
  if (!target || target === tpl.content) {
    if (anchor) tpl.content.appendChild(anchor);
    return tpl.innerHTML;
  }

  if (target.nodeType === 3) {
    const parent = target.parentNode;
    if (!parent) {
      if (anchor) tpl.content.appendChild(anchor);
      return tpl.innerHTML;
    }
    const raw = target.nodeValue ?? '';
    const isCodeText =
      parent.nodeType === 1 && (parent as Element).tagName.toUpperCase() === 'CODE';
    // Marked appends a single synthetic trailing `\n` inside fenced `<pre><code>...</code></pre>`.
    const hasTrailingCodeNewline = isCodeText && raw.endsWith('\n') && raw.length > 1;
    const effectiveEnd = hasTrailingCodeNewline ? raw.length - 1 : raw.length;
    const trailingSuffix = hasTrailingCodeNewline ? '\n' : '';
    const effectiveText = raw.slice(0, effectiveEnd);

    const frag = document.createDocumentFragment();

    if (freshSpans.length > 0 && effectiveEnd > 0) {
      // Match trailing fresh spans right-to-left against effectiveText so surviving chunks
      // seamlessly resume their L->R wipe via negative animation-delay after a structural rebuild.
      const matched: Array<{
        text: string;
        bornAt: number;
        elapsedMs: number;
        withSpark?: boolean;
      }> = [];
      let cursor = effectiveEnd;
      for (let i = freshSpans.length - 1; i >= 0 && cursor > 0; i -= 1) {
        const spec = freshSpans[i]!;
        if (!spec.text) continue;
        if (
          spec.text.length <= cursor &&
          effectiveText.slice(cursor - spec.text.length, cursor) === spec.text
        ) {
          matched.push({
            text: spec.text,
            bornAt: spec.bornAt,
            elapsedMs: spec.elapsedMs,
            withSpark: spec.withSpark,
          });
          cursor -= spec.text.length;
        } else {
          // Partial overlap at inline tag boundary: take matching suffix of spec.text.
          const maxCheck = Math.min(cursor, spec.text.length);
          let overlap = 0;
          while (
            overlap < maxCheck &&
            effectiveText.charCodeAt(cursor - 1 - overlap) ===
              spec.text.charCodeAt(spec.text.length - 1 - overlap)
          ) {
            overlap += 1;
          }
          if (overlap > 0) {
            let splitAt = cursor - overlap;
            if (splitAt > 0 && (effectiveText.charCodeAt(splitAt) & 0xfc00) === 0xdc00) {
              splitAt += 1;
            }
            if (splitAt < cursor) {
              matched.push({
                text: effectiveText.slice(splitAt, cursor),
                bornAt: spec.bornAt,
                elapsedMs: spec.elapsedMs,
                withSpark: spec.withSpark,
              });
              cursor = splitAt;
            }
          }
          break;
        }
      }
      matched.reverse();
      if (cursor > 0) {
        frag.appendChild(document.createTextNode(effectiveText.slice(0, cursor)));
      }
      for (const item of matched) {
        frag.appendChild(
          createFreshChunkElement(item.text, item.bornAt, item.elapsedMs, useRevealMask),
        );
        if (item.withSpark) {
          frag.appendChild(createSparkElement(item.bornAt, item.elapsedMs));
        }
      }
    } else {
      let splitAt = freshTailChars > 0 ? Math.max(0, effectiveEnd - freshTailChars) : effectiveEnd;
      // Never split a UTF-16 surrogate pair.
      if (splitAt > 0 && splitAt < effectiveEnd && (raw.charCodeAt(splitAt) & 0xfc00) === 0xdc00) {
        splitAt -= 1;
      }

      const headText = raw.slice(0, splitAt);
      const freshText = raw.slice(splitAt, effectiveEnd);

      if (headText.length > 0) {
        frag.appendChild(document.createTextNode(headText));
      }
      if (freshText.length > 0) {
        const now =
          typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now();
        frag.appendChild(createFreshChunkElement(freshText, now, 0, useRevealMask));
      }
    }

    if (anchor) {
      frag.appendChild(anchor);
    }
    if (trailingSuffix) {
      frag.appendChild(document.createTextNode(trailingSuffix));
    }
    parent.replaceChild(frag, target);
    return tpl.innerHTML;
  }

  if (target.nodeType === 1) {
    const el = target as Element;
    if (anchor) {
      if (isAtomicTrailingElement(el)) {
        el.parentNode?.insertBefore(anchor, el.nextSibling);
      } else {
        el.appendChild(anchor);
      }
    }
  }

  return tpl.innerHTML;
}
