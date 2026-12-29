import { useEffect, useMemo, useRef } from 'react';
import { Decoration, Extension, type Editor } from '@tiptap/react';

export interface ReviewHighlightQuote {
  id: string;
  quote: string;
  severity: 'warn' | 'block';
  active?: boolean;
}

export type RevealDocLike = {
  descendants: (fn: (node: RevealNodeLike, pos: number) => boolean | void) => void;
};

export type RevealNodeLike = {
  isTextblock: boolean;
  isText: boolean;
  text?: string | null;
  textContent: string;
};

export const REVIEW_HIGHLIGHT_EXTENSION_NAME = 'closureReviewHighlight';

/** Flatten document text with per-character ProseMirror position mapping (textblock sep = '\n'). */
export function buildTextPositionMap(doc: RevealDocLike): { text: string; positions: number[] } {
  const chars: string[] = [];
  const positions: number[] = [];
  let needSep = false;
  doc.descendants((node, pos) => {
    if (node.isTextblock && needSep) {
      chars.push('\n');
      positions.push(pos);
      needSep = false;
    }
    if (node.isText) {
      for (let i = 0; i < node.text!.length; i++) {
        chars.push(node.text![i]);
        positions.push(pos + i);
      }
      needSep = true;
    }
  });
  return { text: chars.join(''), positions };
}

/**
 * Read-only ProseMirror inline decoration extension for manuscript review quotes.
 * Zero document mutations, zero undo history pollution, zero decorations at rest/empty.
 */
export function createReviewHighlightExtension(
  getQuotes: () => readonly ReviewHighlightQuote[],
  mapTextPositions: (doc: RevealDocLike) => {
    text: string;
    positions: number[];
  } = buildTextPositionMap,
) {
  let lastRevision = 0;
  return Extension.create({
    name: REVIEW_HIGHLIGHT_EXTENSION_NAME,
    addDecorations() {
      return {
        update: 'document',
        shouldUpdate: ({ tr }) => {
          const rev = tr.getMeta('reviewHighlightRevision');
          if (typeof rev === 'number' && rev !== lastRevision) {
            lastRevision = rev;
            return true;
          }
          return tr.docChanged && getQuotes().length > 0;
        },
        create: ({ state }) => {
          const quotes = getQuotes();
          if (quotes.length === 0) return [];
          const { text, positions } = mapTextPositions(state.doc);
          if (!text || positions.length === 0) return [];
          const docSize = state.doc.content.size;
          const decorations: Decoration[] = [];
          for (const item of quotes) {
            const needle = item.quote.trim();
            if (!needle) continue;
            const idx = text.indexOf(needle);
            if (idx < 0) continue;
            const from = positions[idx];
            const lastIdx = Math.min(idx + needle.length - 1, positions.length - 1);
            const endPos = positions[lastIdx];
            if (from === undefined || endPos === undefined) continue;
            const to = endPos + 1;
            if (from < 0 || to <= from || to > docSize) continue;
            decorations.push(
              Decoration.Inline(
                from,
                to,
                {
                  class: [
                    'closure-review-hl',
                    item.severity === 'block'
                      ? 'closure-review-hl--block'
                      : 'closure-review-hl--warn',
                    item.active ? 'is-active' : '',
                  ]
                    .filter(Boolean)
                    .join(' '),
                  'data-review-hl-id': item.id,
                  'data-review-hl-severity': item.severity,
                },
                { key: `review-hl-${item.id}-${item.active ? 'a' : 'i'}` },
              ),
            );
          }
          return decorations;
        },
      };
    },
  });
}

export function useReviewHighlightController(
  quotes: readonly ReviewHighlightQuote[] | undefined,
  largeDocSafeMode: boolean,
) {
  const quotesRef = useRef<readonly ReviewHighlightQuote[]>([]);
  const revRef = useRef(0);
  quotesRef.current = largeDocSafeMode ? [] : (quotes ?? []);
  const extension = useMemo(() => createReviewHighlightExtension(() => quotesRef.current), []);
  return { extension, revRef };
}

export function useSyncReviewHighlightDecorations(
  editor: Editor | null,
  quotes: readonly ReviewHighlightQuote[] | undefined,
  largeDocSafeMode: boolean,
  revRef: { current: number },
) {
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    revRef.current += 1;
    try {
      const tr = editor.state.tr.setMeta('reviewHighlightRevision', revRef.current);
      editor.view.dispatch(tr);
      editor.commands.updateDecorations(REVIEW_HIGHLIGHT_EXTENSION_NAME);
    } catch {
      // Editor may be tearing down or mounted without a full DOM view in tests.
    }
  }, [editor, quotes, largeDocSafeMode, revRef]);
}
