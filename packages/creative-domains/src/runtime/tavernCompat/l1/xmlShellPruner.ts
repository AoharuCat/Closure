export interface ParsedXmlShellTag {
  readonly kind: 'open' | 'close';
  readonly tagName: string;
}

const MACRO_COMMENT_RE = /\{\{\/\/[\s\S]*?\}\}/g;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const PURE_OPEN_TAG_RE = /^<([a-zA-Z_][\w.:-]*)(?:\s+[^<>]*[^/<>])?>$/;
const PURE_CLOSE_TAG_RE = /^<\/([a-zA-Z_][\w.:-]*)\s*>$/;

/**
 * Detect whether a prompt entry's content is a pure XML opening or closing wrapper tag
 * (allowing surrounding whitespace, HTML comments `<!-- ... -->`, and ST macro comments `{{// ...}}`).
 * Self-closing tags (`<br/>`) and tags with body text return `null`.
 */
export function parsePureXmlShellTag(content: string | undefined): ParsedXmlShellTag | null {
  if (!content) return null;
  const cleaned = content.replace(MACRO_COMMENT_RE, '').replace(HTML_COMMENT_RE, '').trim();
  if (!cleaned || cleaned.length > 256 || !cleaned.startsWith('<') || !cleaned.endsWith('>')) {
    return null;
  }
  const closeMatch = PURE_CLOSE_TAG_RE.exec(cleaned);
  if (closeMatch) {
    return { kind: 'close', tagName: closeMatch[1]! };
  }
  const openMatch = PURE_OPEN_TAG_RE.exec(cleaned);
  if (openMatch) {
    return { kind: 'open', tagName: openMatch[1]! };
  }
  return null;
}

export interface XmlShellSequenceNode {
  readonly identifier: string;
  /** True when the entry is enabled and emits non-empty content (or is a non-empty marker). */
  readonly hasOutput: boolean;
  /** Parsed XML tag if this entry is a pure open/close XML shell prompt (non-marker). */
  readonly xmlTag: ParsedXmlShellTag | null;
}

export interface XmlShellPruneResult {
  readonly prunedIds: string[];
  readonly prunedIndices: Set<number>;
}

/**
 * Automatically prune matched pairs of pure XML open/close shell entries (e.g. `<character>` / `</character>`,
 * `<settings>` / `</settings>`, `<user>` / `</user>`, `<world_info>` / `</world_info>`) whenever every entry
 * enclosed between them is disabled, skipped, an empty marker, or itself a pruned inner XML shell.
 *
 * Unmatched tags and pairs containing at least one non-empty entry are preserved untouched.
 */
export function pruneEmptyXmlShellSequence(
  nodes: readonly XmlShellSequenceNode[],
): XmlShellPruneResult {
  const prunedIndices = new Set<number>();
  let changed = true;

  // Iteratively collapse innermost empty pairs so nested empty shells
  // (e.g. `<info><character>[empty]</character></info>`) prune cleanly from inside out.
  while (changed) {
    changed = false;
    const openStack: Array<{ index: number; tagLower: string; hasNonEmptyChild: boolean }> = [];

    for (let i = 0; i < nodes.length; i++) {
      if (prunedIndices.has(i)) continue;
      const node = nodes[i]!;

      if (!node.hasOutput) {
        // Disabled entry, skipped entry, empty prompt, or empty marker -> contributes no content.
        continue;
      }

      if (node.xmlTag?.kind === 'open') {
        openStack.push({
          index: i,
          tagLower: node.xmlTag.tagName.toLowerCase(),
          hasNonEmptyChild: false,
        });
        continue;
      }

      if (node.xmlTag?.kind === 'close') {
        const targetLower = node.xmlTag.tagName.toLowerCase();
        let matchIdx = -1;
        for (let s = openStack.length - 1; s >= 0; s--) {
          if (openStack[s]!.tagLower === targetLower) {
            matchIdx = s;
            break;
          }
        }
        if (matchIdx !== -1) {
          const openFrame = openStack[matchIdx]!;
          const hadInnerContent = openFrame.hasNonEmptyChild || openStack.length - 1 > matchIdx;
          // Only prune when `matchIdx` is directly on top of the stack (no unclosed tags inside)
          // and no real content was emitted between open and close.
          if (matchIdx === openStack.length - 1 && !openFrame.hasNonEmptyChild) {
            openStack.pop();
            prunedIndices.add(openFrame.index);
            prunedIndices.add(i);
            changed = true;
            continue;
          }
          // Non-empty matched pair: unwind to matchIdx and mark parent as having real content.
          openStack.length = matchIdx;
          if (openStack.length > 0 && hadInnerContent) {
            openStack[openStack.length - 1]!.hasNonEmptyChild = true;
          }
          continue;
        }
      }

      // Any real content (non-empty prompt, non-empty marker, or unmatched closing tag)
      // marks all enclosing open XML shells as non-empty.
      if (openStack.length > 0) {
        openStack[openStack.length - 1]!.hasNonEmptyChild = true;
      }
    }
  }

  const prunedIds: string[] = [];
  for (let i = 0; i < nodes.length; i++) {
    if (prunedIndices.has(i)) {
      prunedIds.push(nodes[i]!.identifier);
    }
  }

  return { prunedIds, prunedIndices };
}
