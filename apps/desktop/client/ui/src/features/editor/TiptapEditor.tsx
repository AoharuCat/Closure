import { memo, useEffect, useState, useCallback, useMemo, useRef, type RefObject } from 'react';
import { m } from 'motion/react';
import { useEditor, EditorContent, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import { htmlToMarkdown, markdownToHtml } from '../../shared/utils/markdown';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useSettingStore } from '../../shared/store/settingStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { hasActiveBlockingModal, useModalStackStore } from '../../shared/store/modalStackStore';
import { registerEditorContentFlush } from '../../shared/store/editorContentFlush';
import {
  isActiveEditorFindTarget,
  registerEditorFindTarget,
  registerTiptapHistoryHandler,
} from '../../shared/store/editorCommandSlice';
import {
  formatPrimaryModLabel,
  isFindShortcut,
  isPrimaryMod,
  isReplaceShortcut,
  matchesKeyCode,
} from '../../shared/platform/macosShortcuts';
import { useI18n } from '../../shared/i18n/useI18n';
import { LocationRegular, OpenRegular } from '@fluentui/react-icons';
import { ContextMenu, type ContextMenuItem } from '../../shared/components/ContextMenu';
import { Button, FluentIcon, type FluentIconName } from '../../shared/components/fluent';
import {
  GLIDING_CARET_GLIDE_TRANSITION,
  GLIDING_CARET_LINE_WRAP_TRANSITION,
  resolveGlidingCaretVisualStyle,
  useTypingRevealEnabled,
} from '../../shared/components/motion';
import {
  createTiptapTypingRevealExtension,
  measureTiptapCaretCoords,
  type TiptapCaretCoords,
} from './TiptapTypingRevealExtension';
import { diffLineWords } from '../../shared/diff/wordDiff';
import {
  FindReplaceBar,
  type FindReplaceAdapter,
  type FindMatch,
  type FindReplaceMode,
} from './FindReplaceBar';
import { BubbleToolbar } from './file-editor/BubbleToolbar';
import {
  formatInlineCraftContextBlock,
  requestInlineAiGeneration,
  type InlineAiMode,
  type InlineAiPreviewState,
  type InlineAiRequest,
} from './inlineAiEdit';
import { resolveLiveChapterEnhancedTrack } from './inlineAiTrackPolicy';
import {
  inlinePreviewTitleKey,
  loadInlineOpinionsBlock,
  resolveEditorInlineStylePayload,
  warmInlineStyleExemplars,
} from './inlineStyleContext';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { NextBeatCardsPopover, NextBeatCardsTriggerButton } from './NextBeatCardsPopover';
import {
  buildContinueRequestFromEditor,
  resolveEditorCraftSnapshot,
  useTiptapNextBeatCards,
} from './useTiptapNextBeatCards';
import {
  buildCharacterLoreIndex,
  CHARACTER_LORE_CLOSE_GRACE_MS,
  CHARACTER_LORE_HOVER_DELAY_MS,
  findCharacterLoreAtPointer,
  type CharacterLoreHit,
} from './characterLoreHoverExtension';
import { EditorHoverLoreTooltip } from './EditorHoverLoreTooltip';
import { resolveProjectEnhancedPolicyTrack } from '../../shared/components/enhanced';
import type { FileRevealRequest } from '../../shared/store/fileTabsSlice';
import type { SelectionInfo as BaseSelectionInfo } from '../../shared/types/editorSelection';
import {
  createLazySerializationScheduler,
  isLargeDocumentSafeMode,
} from './tiptapSerializationScheduler';
import './inlineAiPreview.css';
import { hasDesktopMethod } from '../../shared/api/callDesktop';
import { FieldError } from '../../shared/components/feedback';

export type TiptapEditorFormat = 'html' | 'markdown';

export type SelectionInfo = BaseSelectionInfo & {
  prefix?: string;
  suffix?: string;
  bodyRange?: { from: number; to: number };
};

/**
 * doc/node 的结构子集（本文件位置换算所需）。不 import ProseMirror 类型包——`@tiptap/pm`
 * 非 ui 包直接依赖（pnpm 严格 node_modules 下不可达），结构化 typing 同样类型安全且零依赖。
 */
export type RevealDocLike = {
  descendants: (fn: (node: RevealNodeLike, pos: number) => boolean | void) => void;
};
export type RevealNodeLike = {
  isTextblock: boolean;
  isText: boolean;
  text?: string | null;
  textContent: string;
};

type TiptapEditorProps = {
  content?: string;
  placeholder?: string;
  onChange?: (value: string) => void;
  editable?: boolean;
  format?: TiptapEditorFormat;
  flush?: boolean;
  extraContextItems?: ContextMenuItem[];
  bubbleMenu?: boolean;
  disableFind?: boolean;
  onSelectionAction?: (
    action: 'review' | 'attach' | 'continue' | 'polish' | 'rewrite' | 'expand' | 'custom',
    selection: SelectionInfo,
  ) => void;
  /** Story 7.1 B1: selection-update listener (also active in readonly mode). */
  onSelectionChange?: (selection: SelectionInfo | null) => void;
  /** C1.2 CR-004: one-shot reveal jump request; call `onRevealHandled` once consumed. */
  reveal?: FileRevealRequest;
  onRevealHandled?: () => void;
  externalSyncVersion?: number;
  onScenarioPivot?: (beatPrompt: string) => void;
};

/**
 * 展平 doc 文本 + 每字符的 ProseMirror position 映射（textblock 之间补 '\n'）。
 * find 的高亮定位与 reveal 跳转共用（同一映射语义单源）。
 */
function buildTextPositionMap(doc: RevealDocLike): { text: string; positions: number[] } {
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

function normalizeBlockNewlines(raw: string): string {
  return raw.replace(/\r?\n+/g, '\n');
}

function buildNormalizedTextPositionMap(doc: RevealDocLike): { text: string; positions: number[] } {
  const { text, positions } = buildTextPositionMap(doc);
  const normChars: string[] = [];
  const normPositions: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\r') continue;
    if (ch === '\n' && normChars[normChars.length - 1] === '\n') continue;
    normChars.push(ch);
    normPositions.push(positions[i]!);
  }
  return { text: normChars.join(''), positions: normPositions };
}

/**
 * CR-004：reveal 请求 → ProseMirror 选区范围。两级粒度（导出供测试）：
 * 1. **文本精确定位**（reveal.text 非空且在展平 doc 文本中命中）：选区覆盖命中原串——
 *    markdown 渲染块结构与源文本行非一一对应（段落间空行不产块），按命中文字定位比
 *    行号换算可靠；
 * 2. **行号近似降级**（无 text / 未命中）：第 N 个 textblock ≈ 源文本第 N 行——散文
 *    markdown 一段一行时即精确行；有段落间空行时偏移近似（滚动到大致段落 + 光标按列
 *    落位）。行号越界夹取到最后一块（文末）。
 * 返回 null = 空文档无处可落。
 */
export function resolveRevealRange(
  doc: RevealDocLike,
  reveal: FileRevealRequest,
): { from: number; to: number } | null {
  if (reveal.text && reveal.text.length > 0) {
    const { text, positions } = buildTextPositionMap(doc);
    const idx = text.indexOf(reveal.text);
    if (idx >= 0 && positions.length > 0) {
      const from = positions[idx]!;
      const lastIdx = Math.min(idx + reveal.text.length - 1, positions.length - 1);
      return { from, to: positions[lastIdx]! + 1 };
    }
  }
  let index = 0;
  let result: { from: number; to: number } | null = null;
  let lastBlockStart: number | null = null;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    lastBlockStart = pos + 1;
    if (result === null && index === reveal.line - 1) {
      // column 为 1-based 码点列；textContent 是 UTF-16——BMP 内 1:1（中文主场景），越界夹取。
      const text = node.textContent;
      const col = reveal.column && reveal.column > 1 ? Math.min(reveal.column - 1, text.length) : 0;
      result = { from: pos + 1 + col, to: pos + 1 + col };
    }
    index++;
    return true;
  });
  if (result !== null) return result;
  if (lastBlockStart !== null) return { from: lastBlockStart, to: lastBlockStart };
  return null;
}

// F5（09-27-fluent2）：工具条图标换 Fluent 语义名（旧 Material ligature 名的等价映射——
// 行为/命令/激活态判定零变更，仅渲染层）。右键菜单仍走共享 ContextMenu 的 F1 图标翻译。
interface ToolbarMenuItem {
  id: string;
  activeName: string;
  icon: FluentIconName;
  i18nKey: string;
  run: (editor: Editor) => void;
}

const menuItems: readonly ToolbarMenuItem[] = [
  {
    id: 'bold',
    activeName: 'bold',
    icon: 'bold',
    i18nKey: 'editor.bold',
    run: (ed) => {
      if (!ed.isDestroyed) ed.chain().focus().toggleBold().run();
    },
  },
  {
    id: 'italic',
    activeName: 'italic',
    icon: 'italic',
    i18nKey: 'editor.italic',
    run: (ed) => {
      if (!ed.isDestroyed) ed.chain().focus().toggleItalic().run();
    },
  },
  {
    id: 'strike',
    activeName: 'strike',
    icon: 'strike',
    i18nKey: 'editor.strikethrough',
    run: (ed) => {
      if (!ed.isDestroyed) ed.chain().focus().toggleStrike().run();
    },
  },
  {
    id: 'codeBlock',
    activeName: 'codeBlock',
    icon: 'code',
    i18nKey: 'editor.codeBlock',
    run: (ed) => {
      if (!ed.isDestroyed) ed.chain().focus().toggleCodeBlock().run();
    },
  },
  {
    id: 'blockquote',
    activeName: 'blockquote',
    icon: 'quote',
    i18nKey: 'editor.quote',
    run: (ed) => {
      if (!ed.isDestroyed) ed.chain().focus().toggleBlockquote().run();
    },
  },
  {
    id: 'bulletList',
    activeName: 'bulletList',
    icon: 'bulletList',
    i18nKey: 'editor.bulletList',
    run: (ed) => {
      if (!ed.isDestroyed) ed.chain().focus().toggleBulletList().run();
    },
  },
  {
    id: 'orderedList',
    activeName: 'orderedList',
    icon: 'numberedList',
    i18nKey: 'editor.orderedList',
    run: (ed) => {
      if (!ed.isDestroyed) ed.chain().focus().toggleOrderedList().run();
    },
  },
];

type HeadingLevel = 1 | 2 | 3;

interface EditorLocationCardEntry {
  key: string;
  cardId?: string;
  objectId?: string;
  mapId?: string;
  mapTitle?: string;
  name: string;
  terms: string[];
  description: string;
  mapped: boolean;
  storyState?: string;
  damageSummary?: string;
  fogVisibility?: string;
  neighborCount?: number;
}

interface ActiveLocationPopoverState {
  entry: EditorLocationCardEntry;
  x: number;
  y: number;
}

function matchLocationInSelection(
  rawText: string,
  entries: readonly EditorLocationCardEntry[],
): EditorLocationCardEntry | null {
  const cleaned = rawText.trim().toLowerCase();
  if (cleaned.length < 2 || entries.length === 0) return null;
  let best: { entry: EditorLocationCardEntry; score: number } | null = null;
  for (const entry of entries) {
    for (const term of entry.terms) {
      const lower = term.toLowerCase();
      if (cleaned === lower) {
        return entry;
      }
      if (cleaned.includes(lower) || (cleaned.length >= 2 && lower.includes(cleaned))) {
        const score = lower.length;
        if (!best || score > best.score) {
          best = { entry, score };
        }
      }
    }
  }
  return best?.entry ?? null;
}

function findLocationAtPointer(
  clientX: number,
  clientY: number,
  target: EventTarget | null,
  entries: readonly EditorLocationCardEntry[],
): EditorLocationCardEntry | null {
  if (entries.length === 0 || typeof document === 'undefined') return null;

  let text: string | null = null;
  let offset: number | null = null;

  const docAny = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof docAny.caretPositionFromPoint === 'function') {
    const pos = docAny.caretPositionFromPoint(clientX, clientY);
    if (pos?.offsetNode && pos.offsetNode.nodeType === Node.TEXT_NODE) {
      text = pos.offsetNode.textContent ?? '';
      offset = pos.offset;
    }
  } else if (typeof docAny.caretRangeFromPoint === 'function') {
    const range = docAny.caretRangeFromPoint(clientX, clientY);
    if (range?.startContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
      text = range.startContainer.textContent ?? '';
      offset = range.startOffset;
    }
  }

  if (text !== null && offset !== null) {
    const lowerText = text.toLowerCase();
    for (const entry of entries) {
      for (const term of entry.terms) {
        const lowerTerm = term.toLowerCase();
        let searchFrom = 0;
        while (searchFrom <= lowerText.length - lowerTerm.length) {
          const hitIdx = lowerText.indexOf(lowerTerm, searchFrom);
          if (hitIdx < 0) break;
          if (offset >= hitIdx && offset <= hitIdx + lowerTerm.length) {
            return entry;
          }
          searchFrom = hitIdx + 1;
        }
      }
    }
    return null;
  }

  // Fallback for environments without caretRangeFromPoint (e.g. jsdom unit tests)
  if (target instanceof HTMLElement) {
    const targetText = target.textContent ?? '';
    return matchLocationInSelection(targetText, entries);
  }
  return null;
}

const SELECTION_CONTEXT_CHARS = 50;

function buildSelectionInfoFromDoc(
  doc: Editor['state']['doc'],
  from: number,
  to: number,
  text: string,
): SelectionInfo {
  const docSize = doc.content.size;
  const safeFrom = Math.max(0, Math.min(from, docSize));
  const safeTo = Math.max(safeFrom, Math.min(to, docSize));
  const before = doc.textBetween(0, safeFrom, '\n\n');
  let after = doc.textBetween(safeTo, Math.min(docSize, safeTo + 256), '\n\n');
  if (after.length < SELECTION_CONTEXT_CHARS && safeTo + 256 < docSize)
    after = doc.textBetween(safeTo, docSize, '\n\n');
  return {
    text,
    from: safeFrom,
    to: safeTo,
    prefix: before.slice(-SELECTION_CONTEXT_CHARS),
    suffix: after.slice(0, SELECTION_CONTEXT_CHARS),
    bodyRange: { from: before.length, to: before.length + text.length },
  };
}

function readEditorSelection(editor: Editor): SelectionInfo | null {
  if (editor.isDestroyed) return null;
  const { from, to, empty } = editor.state.selection;
  if (empty || from >= to) return null;
  const text = editor.state.doc.textBetween(from, to, '\n\n');
  return text ? buildSelectionInfoFromDoc(editor.state.doc, from, to, text) : null;
}

function buildSelectionInfoFromInlineRequest(req: InlineAiRequest): SelectionInfo {
  if (req.mode !== 'continue' && req.from >= req.to) {
    return {
      text: req.targetText,
      from: req.from,
      to: req.to,
      ...(req.customInstruction ? { customInstruction: req.customInstruction } : {}),
    };
  }
  const before =
    req.mode === 'continue' && req.prefixContext.endsWith(req.targetText)
      ? req.prefixContext.slice(0, req.prefixContext.length - req.targetText.length)
      : req.prefixContext;
  return {
    text: req.targetText,
    from: req.from,
    to: req.to,
    prefix: before.slice(-SELECTION_CONTEXT_CHARS),
    suffix: req.suffixContext.slice(0, SELECTION_CONTEXT_CHARS),
    bodyRange: { from: before.length, to: before.length + req.targetText.length },
    ...(req.customInstruction ? { customInstruction: req.customInstruction } : {}),
  };
}

const TIPTAP_CARET_WRAP_DY_THRESHOLD = 6;

const TiptapGlidingCaret = memo(function TiptapGlidingCaret({
  editor,
  hostRef,
  editable,
  isComposingRef,
}: {
  editor: Editor | null;
  hostRef: RefObject<HTMLDivElement | null>;
  editable: boolean;
  isComposingRef: RefObject<boolean>;
}) {
  const typingRevealEnabled = useTypingRevealEnabled();
  const enabled = Boolean(editor && editable && typingRevealEnabled);
  const [coords, setCoords] = useState<TiptapCaretCoords | null>(null);
  const [snapNext, setSnapNext] = useState(true);
  const prevCoordsRef = useRef<TiptapCaretCoords | null>(null);

  const setDomCaretAttr = useCallback((ed: Editor | null, active: boolean) => {
    if (!ed || ed.isDestroyed) return;
    try {
      const dom = ed.view?.dom as HTMLElement | undefined;
      if (!dom) return;
      if (active) dom.setAttribute('data-tiptap-gliding-caret', 'active');
      else dom.removeAttribute('data-tiptap-gliding-caret');
    } catch {
      // View may not be mounted yet.
    }
  }, []);

  useEffect(() => {
    if (!enabled || !editor || editor.isDestroyed || typeof editor.on !== 'function') {
      prevCoordsRef.current = null;
      setCoords(null);
      setSnapNext(true);
      setDomCaretAttr(editor, false);
      return;
    }

    const hide = () => {
      prevCoordsRef.current = null;
      setCoords(null);
      setSnapNext(true);
      setDomCaretAttr(editor, false);
    };

    const sync = () => {
      if (editor.isDestroyed) return;
      const hostEl = hostRef.current;
      const composing = Boolean(isComposingRef.current) || Boolean(editor.view?.composing);
      if (!hostEl || !editor.isFocused || composing || !editor.state?.selection?.empty) {
        hide();
        return;
      }
      const next = measureTiptapCaretCoords(editor, hostEl);
      if (!next) {
        hide();
        return;
      }
      const prev = prevCoordsRef.current;
      const isLineWrap =
        prev === null || Math.abs(next.y - prev.y) > TIPTAP_CARET_WRAP_DY_THRESHOLD;
      setDomCaretAttr(editor, true);
      if (
        prev &&
        Math.abs(next.x - prev.x) < 0.25 &&
        Math.abs(next.y - prev.y) < 0.25 &&
        next.height === prev.height
      ) {
        return;
      }
      prevCoordsRef.current = next;
      setSnapNext(isLineWrap);
      setCoords(next);
    };

    let rafId = 0;
    const scheduleSync = () => {
      if (rafId !== 0) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          sync();
        });
      } else {
        sync();
      }
    };

    editor.on('focus', sync);
    editor.on('blur', hide);
    editor.on('selectionUpdate', sync);
    editor.on('update', sync);

    let viewDom: HTMLElement | null = null;
    try {
      viewDom = editor.view?.dom as HTMLElement | null;
    } catch {
      viewDom = null;
    }
    viewDom?.addEventListener('compositionstart', hide);
    viewDom?.addEventListener('compositionend', scheduleSync);

    const hostEl = hostRef.current;
    const scrollEl = hostEl?.querySelector<HTMLElement>('.tiptap-content') ?? null;
    scrollEl?.addEventListener('scroll', scheduleSync, { passive: true });

    let ro: ResizeObserver | null = null;
    if (hostEl && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(hostEl);
    }

    sync();

    return () => {
      if (typeof editor.off === 'function') {
        editor.off('focus', sync);
        editor.off('blur', hide);
        editor.off('selectionUpdate', sync);
        editor.off('update', sync);
      }
      viewDom?.removeEventListener('compositionstart', hide);
      viewDom?.removeEventListener('compositionend', scheduleSync);
      scrollEl?.removeEventListener('scroll', scheduleSync);
      ro?.disconnect();
      if (rafId !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      setDomCaretAttr(editor, false);
    };
  }, [enabled, editor, hostRef, isComposingRef, setDomCaretAttr]);

  if (!enabled || !coords) return null;

  return (
    <m.span
      aria-hidden="true"
      className="closure-tiptap-gliding-caret closure-gliding-stream-caret"
      data-tiptap-gliding-caret-bar="active"
      data-caret-snap={snapNext ? 'wrap' : 'glide'}
      style={resolveGlidingCaretVisualStyle('glow')}
      initial={{ x: coords.x, y: coords.y, height: coords.height, opacity: 0.4 }}
      animate={{ x: coords.x, y: coords.y, height: coords.height, opacity: 1 }}
      transition={snapNext ? GLIDING_CARET_LINE_WRAP_TRANSITION : GLIDING_CARET_GLIDE_TRANSITION}
    />
  );
});

export function TiptapEditor({
  content = '',
  placeholder = '',
  onChange,
  editable = true,
  format = 'html',
  flush = false,
  extraContextItems,
  bubbleMenu = false,
  disableFind = false,
  onSelectionAction,
  onSelectionChange,
  reveal,
  onRevealHandled,
  externalSyncVersion,
  onScenarioPivot,
}: TiptapEditorProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const spellCheck = useAppStore((s) => s.spellCheck);
  const currentProject = useAppStore((s) => s.currentProject);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const activeProjectPath = currentProject?.path ?? null;
  const isWritingActive = useAppStore((s) => s.activePage === 'writing');
  const isSandboxShowcase = Boolean(
    (currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase,
  );
  const allowAdultLore = useMemo(() => {
    if (isSandboxShowcase) return false;
    return (
      resolveProjectEnhancedPolicyTrack(
        currentProject as Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
        projectWritingRulesByPath,
      ) === 'r18'
    );
  }, [isSandboxShowcase, currentProject, projectWritingRulesByPath]);
  const rawAssetCards = useAppStore((s) => s.creativeFields.asset_cards);
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const selectSettingCard = useSettingStore((s) => s.selectSettingCard);
  const setSettingTab = useSettingStore((s) => s.setSettingTab);
  const requestSettingDetailOpen = useSettingStore((s) => s.requestSettingDetailOpen);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const setMainView = useAppStore((s) => s.setMainView);
  const [initialHtml] = useState(() => (format === 'markdown' ? markdownToHtml(content) : content));
  const [findMode, setFindMode] = useState<FindReplaceMode | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    selection: SelectionInfo | null;
  } | null>(null);
  const [inlinePreview, setInlinePreview] = useState<InlineAiPreviewState | null>(null);
  // Wave 8B strict redline: prose stays 100% decoration-free by default; hover popover is strictly opt-in (default false).
  const [locationHintsEnabled, setLocationHintsEnabled] = useState(false);
  const [activeLocationCard, setActiveLocationCard] = useState<ActiveLocationPopoverState | null>(
    null,
  );
  const locationHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const locationPopoverRef = useRef<HTMLDivElement>(null);
  // Wave 7: Character Hover Lore Tooltip (zero prose decorations, zero keystroke full-chapter scan).
  const [activeCharacterLore, setActiveCharacterLore] = useState<{
    hit: CharacterLoreHit;
    x: number;
    y: number;
  } | null>(null);
  const characterLoreHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const characterLoreCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const characterLorePopoverRef = useRef<HTMLDivElement>(null);
  const isHoveringLoreCardRef = useRef(false);
  const dismissCharacterLoreRef = useRef<() => void>(() => {});
  const inlineAiSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const proseHostRef = useRef<HTMLDivElement>(null);

  // Lazy dirty-tracked serialization (>=1200ms idle debounce + requestIdleCallback;
  // flushes immediately on blur / Cmd+S / save / unmount). Supports >500KB safe mode.
  const onChangeRef = useRef(onChange);
  const formatRef = useRef(format);
  onChangeRef.current = onChange;
  formatRef.current = format;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const onRevealHandledRef = useRef(onRevealHandled);
  onRevealHandledRef.current = onRevealHandled;
  const schedulerRef = useRef(createLazySerializationScheduler());
  const [largeDocSafeMode, setLargeDocSafeMode] = useState(() =>
    isLargeDocumentSafeMode(content.length),
  );
  const largeDocSafeModeRef = useRef(largeDocSafeMode);
  largeDocSafeModeRef.current = largeDocSafeMode;
  const lastSyncedContentRef = useRef(content);
  const lastEmittedToParentRef = useRef<string | null>(null);
  const prevContentPropRef = useRef(content);
  const prevExternalSyncVersionRef = useRef(externalSyncVersion);
  const deferredExternalSyncRef = useRef<{ content: string; format: 'markdown' | 'html' } | null>(
    null,
  );
  const applyDeferredExternalRef = useRef<
    ((nextContent: string, nextFormat: 'markdown' | 'html') => void) | null
  >(null);
  const lastSelectionNonEmptyRef = useRef(false);
  const isComposingRef = useRef(false);
  const docListenersRef = useRef<Set<() => void>>(new Set());

  const notifyDocListeners = useCallback(() => {
    for (const listener of docListenersRef.current) {
      listener();
    }
  }, []);

  const flushChange = useCallback(() => {
    schedulerRef.current.flushNow();
  }, []);

  const finishComposition = () => {
    isComposingRef.current = false;
    const deferred = deferredExternalSyncRef.current;
    if (!deferred) return;
    deferredExternalSyncRef.current = null;
    applyDeferredExternalRef.current?.(deferred.content, deferred.format);
  };

  const typingRevealExtension = useMemo(
    () =>
      createTiptapTypingRevealExtension({
        isComposing: () => isComposingRef.current || largeDocSafeModeRef.current,
      }),
    [],
  );

  const editor = useEditor({
    extensions: [
      StarterKit,
      Placeholder.configure({ placeholder: placeholder || t('editor.startWriting') }),
      typingRevealExtension,
    ],
    content: initialHtml,
    editable,
    editorProps: {
      attributes: { spellcheck: String(spellCheck && !largeDocSafeModeRef.current) },
      handleDOMEvents: {
        compositionstart: () => {
          isComposingRef.current = true;
          return false;
        },
        compositionend: () => {
          finishComposition();
          return false;
        },
      },
    },
    onUpdate: ({ editor: e }) => {
      if (!e || e.isDestroyed) return;
      dismissCharacterLoreRef.current();
      notifyDocListeners();
      const nextLarge = isLargeDocumentSafeMode(e.state.doc.content.size);
      if (nextLarge !== largeDocSafeModeRef.current) {
        largeDocSafeModeRef.current = nextLarge;
        setLargeDocSafeMode(nextLarge);
      }
      if (!onChangeRef.current) return;
      // Defer getHTML+Turndown to idle / blur / save and skip no-op emits.
      schedulerRef.current.schedule(() => {
        if (!e || e.isDestroyed) return;
        const html = e.getHTML();
        const serialized = formatRef.current === 'markdown' ? htmlToMarkdown(html) : html;
        if (serialized === (lastEmittedToParentRef.current ?? lastSyncedContentRef.current)) return;
        lastEmittedToParentRef.current = serialized;
        onChangeRef.current?.(serialized);
      }, largeDocSafeModeRef.current);
    },
    onSelectionUpdate: ({ editor: e }) => {
      if (!e || e.isDestroyed) return;
      // Story 7.1 B1: readonly selection listener. Mirror onSelectionAction's
      // extraction (textBetween with '\n\n' block separator) so multi-block
      // selections match markdown source. Fires null when selection is empty
      // so consumers can hide selection-dependent UI (e.g. 「指挥这段」 button).
      const cb = onSelectionChangeRef.current;
      if (!cb) return;
      const { from, to, empty } = e.state.selection;
      if (empty) {
        if (!lastSelectionNonEmptyRef.current) return;
        lastSelectionNonEmptyRef.current = false;
        cb(null);
        return;
      }
      const text = e.state.doc.textBetween(from, to, '\n\n');
      if (text) {
        lastSelectionNonEmptyRef.current = true;
        cb(buildSelectionInfoFromDoc(e.state.doc, from, to, text));
      } else if (lastSelectionNonEmptyRef.current) {
        lastSelectionNonEmptyRef.current = false;
        cb(null);
      }
    },
    onBlur: ({ event }) => {
      flushChange();
      const related = (event as FocusEvent | undefined)?.relatedTarget;
      const movedIntoPopover =
        related instanceof Node && Boolean(characterLorePopoverRef.current?.contains(related));
      if (!movedIntoPopover && !isHoveringLoreCardRef.current) dismissCharacterLoreRef.current();
    },
  });

  // Flush any pending edit when the editor unmounts (tab switch / remount) so
  // the last keystrokes within the debounce window are never dropped.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inlineAiSeqRef.current += 1;
      if (locationHoverTimerRef.current) {
        clearTimeout(locationHoverTimerRef.current);
        locationHoverTimerRef.current = null;
      }
      if (characterLoreHoverTimerRef.current) {
        clearTimeout(characterLoreHoverTimerRef.current);
        characterLoreHoverTimerRef.current = null;
      }
      if (characterLoreCloseTimerRef.current) {
        clearTimeout(characterLoreCloseTimerRef.current);
        characterLoreCloseTimerRef.current = null;
      }
      flushChange();
    };
  }, [flushChange]);

  const locationEntries = useMemo<EditorLocationCardEntry[]>(() => {
    const cards = Array.isArray(rawAssetCards)
      ? (rawAssetCards as Array<{
          id?: string;
          type?: string;
          name?: string;
          summary?: string;
          description?: string;
          environment?:
            | { atmosphere?: string; terrain?: string; currentSituation?: string }
            | string
            | null;
          basics?: { aliases?: string[]; region?: string } | null;
        }>)
      : [];
    const bindingsByLocationId = new Map<
      string,
      NonNullable<typeof atlasSnapshot>['locationBindings'][number]
    >();
    const bindingsByTitle = new Map<
      string,
      NonNullable<typeof atlasSnapshot>['locationBindings'][number]
    >();
    if (atlasSnapshot?.hasAtlas) {
      for (const b of atlasSnapshot.locationBindings) {
        if (b.locationId) bindingsByLocationId.set(b.locationId, b);
        bindingsByTitle.set(b.title.trim().toLowerCase(), b);
      }
    }

    const out: EditorLocationCardEntry[] = [];
    const seenObjectIds = new Set<string>();

    for (const card of cards) {
      if (
        card?.type !== 'location' ||
        typeof card.id !== 'string' ||
        typeof card.name !== 'string'
      ) {
        continue;
      }
      const primary = card.name.trim();
      if (primary.length < 2) continue;
      const binding =
        bindingsByLocationId.get(card.id) ?? bindingsByTitle.get(primary.toLowerCase());
      if (binding) seenObjectIds.add(binding.objectId);
      const terms = Array.from(
        new Set(
          [primary, ...(card.basics?.aliases ?? [])]
            .map((s) => (typeof s === 'string' ? s.trim() : ''))
            .filter((s) => s.length >= 2),
        ),
      ).sort((a, b) => b.length - a.length);

      let desc = '';
      if (typeof card.environment === 'string' && card.environment.trim()) {
        desc = card.environment.trim();
      } else if (card.environment && typeof card.environment === 'object') {
        desc = [
          card.environment.atmosphere,
          card.environment.terrain,
          card.environment.currentSituation,
        ]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .join(' · ');
      }
      if (!desc) {
        desc =
          card.summary?.trim() || card.description?.trim() || card.basics?.region?.trim() || '';
      }

      out.push({
        key: `card:${card.id}`,
        cardId: card.id,
        objectId: binding?.objectId,
        mapId: binding?.mapId,
        mapTitle: binding?.mapTitle,
        name: primary,
        terms,
        description: desc,
        mapped: Boolean(binding),
        storyState: binding?.storyState,
        damageSummary: binding?.damageSummary,
        fogVisibility: binding?.fogVisibility,
        neighborCount: binding?.neighborCount,
      });
    }

    if (atlasSnapshot?.hasAtlas) {
      for (const b of atlasSnapshot.locationBindings) {
        if (seenObjectIds.has(b.objectId)) continue;
        const primary = b.title.trim();
        if (primary.length < 2) continue;
        out.push({
          key: `obj:${b.objectId}`,
          cardId: b.locationId,
          objectId: b.objectId,
          mapId: b.mapId,
          mapTitle: b.mapTitle,
          name: primary,
          terms: [primary],
          description: b.damageSummary?.trim() || b.powerCeilingLabel?.trim() || '',
          mapped: true,
          storyState: b.storyState,
          damageSummary: b.damageSummary,
          fogVisibility: b.fogVisibility,
          neighborCount: b.neighborCount,
        });
      }
    }

    return out;
  }, [rawAssetCards, atlasSnapshot]);

  useEffect(() => {
    if (!activeLocationCard) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        useModalStackStore.getState().hasAnyModal() ||
        useConfirmStore.getState().confirmOpen ||
        hasActiveBlockingModal()
      )
        return;
      e.stopPropagation();
      setActiveLocationCard(null);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (
        locationPopoverRef.current &&
        e.target instanceof Node &&
        !locationPopoverRef.current.contains(e.target)
      ) {
        setActiveLocationCard(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [activeLocationCard]);

  const clearLocationHoverTimer = useCallback(() => {
    if (locationHoverTimerRef.current) {
      clearTimeout(locationHoverTimerRef.current);
      locationHoverTimerRef.current = null;
    }
  }, []);

  // Wave 7: Character name index recomputed strictly on asset_cards / rating-track change (never per keystroke).
  const characterLoreIndex = useMemo(
    () => buildCharacterLoreIndex(rawAssetCards, { allowAdult: allowAdultLore }),
    [rawAssetCards, allowAdultLore],
  );

  const clearCharacterLoreOpenTimer = useCallback(() => {
    if (characterLoreHoverTimerRef.current) {
      clearTimeout(characterLoreHoverTimerRef.current);
      characterLoreHoverTimerRef.current = null;
    }
  }, []);

  const clearCharacterLoreCloseTimer = useCallback(() => {
    if (characterLoreCloseTimerRef.current) {
      clearTimeout(characterLoreCloseTimerRef.current);
      characterLoreCloseTimerRef.current = null;
    }
  }, []);

  const dismissCharacterLore = useCallback(() => {
    clearCharacterLoreOpenTimer();
    clearCharacterLoreCloseTimer();
    isHoveringLoreCardRef.current = false;
    setActiveCharacterLore(null);
  }, [clearCharacterLoreOpenTimer, clearCharacterLoreCloseTimer]);
  dismissCharacterLoreRef.current = dismissCharacterLore;

  const scheduleCharacterLoreClose = useCallback(() => {
    clearCharacterLoreCloseTimer();
    characterLoreCloseTimerRef.current = setTimeout(() => {
      characterLoreCloseTimerRef.current = null;
      if (!isHoveringLoreCardRef.current) {
        setActiveCharacterLore(null);
      }
    }, CHARACTER_LORE_CLOSE_GRACE_MS);
  }, [clearCharacterLoreCloseTimer]);

  useEffect(() => {
    dismissCharacterLore();
  }, [activeProjectPath, isWritingActive, allowAdultLore, dismissCharacterLore]);

  useEffect(() => {
    if (!activeCharacterLore) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        useModalStackStore.getState().hasAnyModal() ||
        useConfirmStore.getState().confirmOpen ||
        hasActiveBlockingModal()
      ) {
        return;
      }
      e.stopPropagation();
      dismissCharacterLore();
    };
    const onMouseDown = (e: MouseEvent) => {
      if (
        characterLorePopoverRef.current &&
        e.target instanceof Node &&
        !characterLorePopoverRef.current.contains(e.target)
      ) {
        dismissCharacterLore();
      }
    };
    const onScroll = (e: Event) => {
      if (
        characterLorePopoverRef.current &&
        e.target instanceof Node &&
        characterLorePopoverRef.current.contains(e.target)
      ) {
        return;
      }
      dismissCharacterLore();
    };
    const onWindowBlur = () => {
      dismissCharacterLore();
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        dismissCharacterLore();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [activeCharacterLore, dismissCharacterLore]);

  const handleProseMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const clientX = e.clientX;
      const clientY = e.clientY;
      const target = e.target;

      if (locationHintsEnabled && locationEntries.length > 0) {
        clearLocationHoverTimer();
        locationHoverTimerRef.current = setTimeout(() => {
          const hit = findLocationAtPointer(clientX, clientY, target, locationEntries);
          if (hit) {
            dismissCharacterLore();
            setActiveLocationCard({ entry: hit, x: clientX, y: clientY });
          }
        }, 450);
      }

      if (characterLoreIndex.bindings.length > 0) {
        clearCharacterLoreOpenTimer();
        characterLoreHoverTimerRef.current = setTimeout(() => {
          characterLoreHoverTimerRef.current = null;
          const hit = findCharacterLoreAtPointer(clientX, clientY, target, characterLoreIndex);
          if (hit) {
            clearCharacterLoreCloseTimer();
            setActiveLocationCard(null);
            setActiveCharacterLore({ hit, x: clientX, y: clientY });
          } else if (!isHoveringLoreCardRef.current) {
            scheduleCharacterLoreClose();
          }
        }, CHARACTER_LORE_HOVER_DELAY_MS);
      }
    },
    [
      locationHintsEnabled,
      locationEntries,
      clearLocationHoverTimer,
      characterLoreIndex,
      clearCharacterLoreOpenTimer,
      clearCharacterLoreCloseTimer,
      dismissCharacterLore,
      scheduleCharacterLoreClose,
    ],
  );

  const handleProseMouseLeave = useCallback(() => {
    if (locationHintsEnabled) {
      clearLocationHoverTimer();
    }
    clearCharacterLoreOpenTimer();
    if (activeCharacterLore) {
      scheduleCharacterLoreClose();
    }
  }, [
    locationHintsEnabled,
    clearLocationHoverTimer,
    clearCharacterLoreOpenTimer,
    activeCharacterLore,
    scheduleCharacterLoreClose,
  ]);

  const handleProseKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') {
        return;
      }
      if (activeCharacterLore || characterLoreHoverTimerRef.current !== null) {
        dismissCharacterLore();
      }
    },
    [activeCharacterLore, dismissCharacterLore],
  );

  const handleOpenCharacterSettingCard = useCallback(
    (cardId: string) => {
      if (!activeProjectPath) return;
      dismissCharacterLore();
      setSettingTab('cards');
      selectSettingCard(cardId);
      requestSettingDetailOpen();
      setActivePage('setting');
      setMainView('page');
    },
    [
      activeProjectPath,
      dismissCharacterLore,
      setSettingTab,
      selectSettingCard,
      requestSettingDetailOpen,
      setActivePage,
      setMainView,
    ],
  );

  const handleProseClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!locationHintsEnabled || locationEntries.length === 0) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      clearLocationHoverTimer();
      const hit = findLocationAtPointer(e.clientX, e.clientY, e.target, locationEntries);
      if (hit) {
        e.preventDefault();
        setActiveLocationCard({ entry: hit, x: e.clientX, y: e.clientY });
      }
    },
    [locationHintsEnabled, locationEntries, clearLocationHoverTimer],
  );

  const handleFocusLocationInAtlas = useCallback(
    (entry: EditorLocationCardEntry) => {
      if (!activeProjectPath) return;
      setActiveLocationCard(null);
      const returnOrigin = {
        page: useAppStore.getState().activePage,
        label: entry.name,
      };
      if (entry.objectId) {
        focusWorldMap(
          activeProjectPath,
          {
            kind: 'object',
            objectId: entry.objectId,
            ...(entry.mapId ? { mapId: entry.mapId } : {}),
          },
          { returnOrigin },
        );
      } else if (entry.cardId) {
        focusWorldMap(
          activeProjectPath,
          { kind: 'location-card', assetCardId: entry.cardId },
          { returnOrigin },
        );
      }
    },
    [activeProjectPath, focusWorldMap],
  );

  // Save / project-switch / dirty checks call flushPendingEditorContent first.
  useEffect(() => registerEditorContentFlush(flushChange), [flushChange]);
  useEffect(() => {
    if (!editor || editor.isDestroyed || !editable) return;
    return registerTiptapHistoryHandler({
      getContainer: () => wrapperRef.current,
      undo: () => (!editor.isDestroyed ? editor.commands.undo() : false),
      redo: () => (!editor.isDestroyed ? editor.commands.redo() : false),
    });
  }, [editor, editable]);

  // Reactively reflect the spellcheck setting onto the editable element while preserving handleDOMEvents.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const prevProps = editor.options?.editorProps ?? {};
    const prevAttrs = prevProps.attributes;
    const effectiveSpellCheck = String(spellCheck && !largeDocSafeMode);
    const attributes =
      typeof prevAttrs === 'function'
        ? (state: Parameters<typeof prevAttrs>[0]) => ({
            ...prevAttrs(state),
            spellcheck: effectiveSpellCheck,
          })
        : { ...(prevAttrs ?? {}), spellcheck: effectiveSpellCheck };
    editor.setOptions({ editorProps: { ...prevProps, attributes } });
  }, [editor, spellCheck, largeDocSafeMode]);

  const handleFindClose = useCallback(() => {
    setFindMode(null);
    if (editor && !editor.isDestroyed) editor.commands.focus();
  }, [editor]);

  const findRequest = useAppStore((s) => s.findRequest);
  const handledFindNonceRef = useRef(useAppStore.getState().findRequest?.nonce ?? 0);
  const findTargetIdRef = useRef<symbol | null>(null);
  useEffect(() => {
    if (!editor || editor.isDestroyed || !editable || disableFind) {
      findTargetIdRef.current = null;
      return;
    }
    const el = wrapperRef.current;
    if (!el) return;
    const reg = registerEditorFindTarget(() => wrapperRef.current);
    findTargetIdRef.current = reg.id;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isPrimaryMod(e) && !e.altKey && matchesKeyCode(e, 'S')) {
        flushChange();
        return;
      }
      if (isFindShortcut(e)) {
        e.preventDefault();
        setFindMode('find');
      } else if (isReplaceShortcut(e)) {
        e.preventDefault();
        setFindMode('replace');
      }
    };
    el.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('keydown', onKey);
      reg.unregister();
      if (findTargetIdRef.current === reg.id) findTargetIdRef.current = null;
    };
  }, [editor, editable, disableFind, flushChange]);
  useEffect(() => {
    if (!findRequest) {
      handledFindNonceRef.current = 0;
      return;
    }
    if (findRequest.nonce <= handledFindNonceRef.current) return;
    handledFindNonceRef.current = findRequest.nonce;
    if (!editable || disableFind || !isActiveEditorFindTarget(findTargetIdRef.current)) return;
    setFindMode(findRequest.mode);
  }, [findRequest, editable, disableFind]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editable !== editor.isEditable) editor.setEditable(editable);
  }, [editor, editable]);

  // C1.2 CR-004：一次性跳转定位——编辑器就绪 + reveal 请求到达后，选区落到目标位置并滚动。
  // reveal 是每次 openFile 新建的对象（identity 变化即触发）；完成后回调消费方清 store
  // pending（reveal 变 undefined 时本 effect 再跑一次但直接 return，不重复跳）。
  useEffect(() => {
    if (!editor || editor.isDestroyed || !reveal) return;
    const range = resolveRevealRange(editor.state.doc, reveal);
    if (range) {
      editor.chain().focus().setTextSelection(range).scrollIntoView().run();
    }
    onRevealHandledRef.current?.();
  }, [editor, reveal]);

  const applyExternalContent = useCallback(
    (nextContent: string, nextFormat: 'markdown' | 'html') => {
      if (!editor || editor.isDestroyed) return;
      schedulerRef.current.cancel();
      lastEmittedToParentRef.current = null;
      prevContentPropRef.current = nextContent;
      lastSyncedContentRef.current = nextContent;
      const nextLarge = isLargeDocumentSafeMode(nextContent.length);
      if (nextLarge !== largeDocSafeModeRef.current) {
        largeDocSafeModeRef.current = nextLarge;
        setLargeDocSafeMode(nextLarge);
      }
      const wasFocused = editor.isFocused;
      const prevSelectionFrom = editor.state.selection.from;
      editor.commands.setContent(
        nextFormat === 'markdown' ? markdownToHtml(nextContent) : nextContent,
        { emitUpdate: false },
      );
      if (wasFocused && !editor.isDestroyed) {
        const clampedPos = Math.min(
          Math.max(1, prevSelectionFrom),
          Math.max(1, editor.state.doc.content.size),
        );
        try {
          editor.commands.setTextSelection(clampedPos);
        } catch {
          /* Ignore clamp edge cases */
        }
      }
      notifyDocListeners();
    },
    [editor, notifyDocListeners],
  );
  applyDeferredExternalRef.current = applyExternalContent;

  // Sync external `content` updates; never advance `prevContentPropRef` when deferred by IME/debounce,
  // and cancel stale pending serialization on forced external reloads (re-applying after compositionend).
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const forcedExternal =
      externalSyncVersion !== undefined &&
      externalSyncVersion !== prevExternalSyncVersionRef.current;
    if (externalSyncVersion !== undefined) prevExternalSyncVersionRef.current = externalSyncVersion;
    if (!editable) {
      deferredExternalSyncRef.current = null;
      prevContentPropRef.current = content;
      lastSyncedContentRef.current = content;
      lastEmittedToParentRef.current = null;
      editor.commands.setContent(format === 'markdown' ? markdownToHtml(content) : content, {
        emitUpdate: false,
      });
      notifyDocListeners();
      return;
    }
    if (forcedExternal) {
      schedulerRef.current.cancel();
      lastEmittedToParentRef.current = null;
      if (isComposingRef.current) {
        deferredExternalSyncRef.current = { content, format };
        return;
      }
      deferredExternalSyncRef.current = null;
      applyExternalContent(content, format);
      return;
    }
    const prevProp = prevContentPropRef.current;
    if (lastEmittedToParentRef.current !== null) {
      if (content === lastEmittedToParentRef.current) {
        prevContentPropRef.current = content;
        lastSyncedContentRef.current = content;
        lastEmittedToParentRef.current = null;
        return;
      }
      if (content === prevProp) return;
      lastEmittedToParentRef.current = null;
    }
    if (content === lastSyncedContentRef.current) {
      prevContentPropRef.current = content;
      return;
    }
    if (isComposingRef.current) {
      schedulerRef.current.cancel();
      deferredExternalSyncRef.current = { content, format };
      return;
    }
    if (editor.isFocused && schedulerRef.current.isDirty()) return;
    deferredExternalSyncRef.current = null;
    applyExternalContent(content, format);
  }, [
    editor,
    editable,
    content,
    format,
    externalSyncVersion,
    applyExternalContent,
    notifyDocListeners,
  ]);

  const findAdapter: FindReplaceAdapter = useMemo(() => {
    if (!editor || editor.isDestroyed) {
      return { getText: () => '', highlight: () => {}, replaceOne: () => {}, replaceAll: () => {} };
    }

    return {
      getText: () => (editor.isDestroyed ? '' : buildTextPositionMap(editor.state.doc).text),
      subscribe: (listener: () => void) => {
        docListenersRef.current.add(listener);
        return () => {
          docListenersRef.current.delete(listener);
        };
      },
      highlight: (match: FindMatch) => {
        if (editor.isDestroyed) return;
        const { positions } = buildTextPositionMap(editor.state.doc);
        if (positions.length === 0 || match.start >= positions.length) return;
        const from = positions[match.start] ?? 0;
        const to =
          match.end > 0
            ? (positions[Math.min(match.end - 1, positions.length - 1)] ?? 0) + 1
            : from;
        editor.chain().setTextSelection({ from, to }).scrollIntoView().run();
      },
      replaceOne: (match: FindMatch, replacement: string) => {
        if (editor.isDestroyed) return;
        const { positions } = buildTextPositionMap(editor.state.doc);
        if (positions.length === 0 || match.start >= positions.length) return;
        const from = positions[match.start] ?? 0;
        const to =
          match.end > 0
            ? (positions[Math.min(match.end - 1, positions.length - 1)] ?? 0) + 1
            : from;
        const tr = editor.state.tr.insertText(replacement, from, to);
        editor.view.dispatch(tr);
      },
      replaceAll: (matches: FindMatch[], replacement: string) => {
        if (editor.isDestroyed || matches.length === 0) return;
        const { positions } = buildTextPositionMap(editor.state.doc);
        if (positions.length === 0) return;
        const tr = editor.state.tr;
        for (let i = matches.length - 1; i >= 0; i--) {
          const m = matches[i]!;
          if (m.start >= positions.length) continue;
          const from = positions[m.start] ?? 0;
          const to =
            m.end > 0 ? (positions[Math.min(m.end - 1, positions.length - 1)] ?? 0) + 1 : from;
          tr.insertText(replacement, from, to);
        }
        if (tr.docChanged) {
          editor.view.dispatch(tr);
        }
      },
    };
  }, [editor]);

  const canUseInlineAi = editable && (bubbleMenu || Boolean(onSelectionAction));
  const aiPreviewBusy = inlinePreview?.status === 'loading';
  useEffect(() => {
    if (editable && !isSandboxShowcase) warmInlineStyleExemplars(activeProjectPath);
  }, [activeProjectPath, editable, isSandboxShowcase]);

  const triggerInlineAi = async (
    mode: InlineAiMode,
    selectionOverride?: SelectionInfo,
    customInstruction?: string,
  ) => {
    if (!editable || !editor || editor.isDestroyed) return;
    let request: InlineAiRequest;
    if (mode === 'continue') {
      if (selectionOverride && selectionOverride.text.trim()) {
        const docSize = editor.state.doc.content.size;
        const safeDocEnd = Math.max(1, docSize - 1);
        const anchorTo = Math.min(Math.max(1, selectionOverride.to), safeDocEnd);
        request = {
          mode: 'continue',
          targetText: selectionOverride.text,
          from: anchorTo,
          to: anchorTo,
          prefixContext: editor.state.doc.textBetween(0, anchorTo, '\n\n'),
          suffixContext: editor.state.doc.textBetween(anchorTo, docSize, '\n\n'),
          ...(customInstruction ? { customInstruction } : {}),
        };
      } else {
        const base = buildContinueRequestFromEditor(editor);
        request = customInstruction ? { ...base, customInstruction } : base;
      }
    } else {
      const sel = selectionOverride ?? readEditorSelection(editor);
      if (!sel || !sel.text.trim()) return;
      const docSize = editor.state.doc.content.size;
      const safeFrom = Math.max(0, Math.min(sel.from, docSize));
      const safeTo = Math.max(safeFrom, Math.min(sel.to, docSize));
      request = {
        mode,
        targetText: sel.text,
        from: safeFrom,
        to: safeTo,
        prefixContext: editor.state.doc.textBetween(0, safeFrom, '\n\n'),
        suffixContext: editor.state.doc.textBetween(safeTo, docSize, '\n\n'),
        ...(customInstruction ? { customInstruction } : {}),
      };
    }

    const hasGenerateBridge =
      typeof window !== 'undefined' && hasDesktopMethod('models', 'generateText');
    if (!hasGenerateBridge) {
      if (onSelectionAction) {
        onSelectionAction(mode, buildSelectionInfoFromInlineRequest(request));
        return;
      }
      setInlinePreview({
        id: `inline-ai-${Date.now()}`,
        request,
        status: 'error',
        errorMessage: t('editor.aiErrorUnavailable'),
      });
      return;
    }

    const seq = ++inlineAiSeqRef.current;
    const previewId = `inline-ai-${seq}`;
    setInlinePreview({ id: previewId, request, status: 'loading' });

    try {
      const appState = useAppStore.getState();
      const projectPath = appState.currentProject?.path;
      const isSandbox = isSandboxShowcaseMeta(appState.currentProject);
      const resolvedCraft = resolveEditorCraftSnapshot(projectPath);
      const enhancedTrack = resolveLiveChapterEnhancedTrack(resolvedCraft.chapterId);
      const stylePayload = resolveEditorInlineStylePayload(
        projectPath,
        isSandbox,
        enhancedTrack,
        appState.projectWritingRulesByPath,
      );
      const opinionsMarkdown = await loadInlineOpinionsBlock(
        projectPath,
        isSandbox,
        resolvedCraft.chapterId,
      );
      if (!mountedRef.current || editor.isDestroyed || inlineAiSeqRef.current !== seq) return;
      const craftContextBlock = formatInlineCraftContextBlock({
        authorOpinionsMarkdown: opinionsMarkdown,
        proseScaleCalibration: resolvedCraft.proseScaleCalibration,
        sceneBlueprints: resolvedCraft.sceneBlueprints,
        ...stylePayload,
      });
      const generated = await requestInlineAiGeneration(request, {
        locale: resolvedLocale,
        modelConfig: appState.modelConfig,
        track: enhancedTrack,
        ...(resolvedCraft.chapterId ? { targetChapterId: resolvedCraft.chapterId } : {}),
        ...(craftContextBlock ? { craftContextBlock } : {}),
      });
      if (!mountedRef.current || editor.isDestroyed || inlineAiSeqRef.current !== seq) return;
      if (!generated.trim()) {
        setInlinePreview({
          id: previewId,
          request,
          status: 'error',
          errorMessage: t('editor.aiErrorEmpty'),
        });
        return;
      }
      setInlinePreview({
        id: previewId,
        request,
        status: 'ready',
        generatedText: generated,
      });
    } catch (err) {
      if (!mountedRef.current || editor.isDestroyed || inlineAiSeqRef.current !== seq) return;
      const reason = err instanceof Error ? err.message : String(err);
      const message =
        reason === 'inline-ai-bridge-unavailable'
          ? t('editor.aiErrorUnavailable')
          : t('editor.aiErrorFailed', { reason });
      setInlinePreview({
        id: previewId,
        request,
        status: 'error',
        errorMessage: message,
      });
    }
  };

  const handleCancelOrRejectInlineAi = () => {
    inlineAiSeqRef.current += 1;
    setInlinePreview(null);
  };

  const nextBeats = useTiptapNextBeatCards({
    editor,
    editable,
    activeProjectPath,
    isSandboxShowcase,
    rawAssetCards,
    mountedRef,
    readBaseline: () => ({
      baselineText:
        editor && !editor.isDestroyed
          ? buildContinueRequestFromEditor(editor).prefixContext.slice(-2400)
          : '',
      selectionSnapshot:
        editor && !editor.isDestroyed ? (readEditorSelection(editor) ?? undefined) : undefined,
    }),
    clearInlinePreview: () => setInlinePreview(null),
    flushChange,
    onScenarioPivot,
    triggerInlineAi,
    t,
  });

  if (!editor || editor.isDestroyed) return null;

  const handleAcceptInlineAi = () => {
    if (
      !editor ||
      editor.isDestroyed ||
      !inlinePreview ||
      inlinePreview.status !== 'ready' ||
      !inlinePreview.generatedText
    )
      return;
    const { request, generatedText } = inlinePreview;
    const docSize = editor.state.doc.content.size;

    if (request.mode === 'continue') {
      const safeDocEnd = Math.max(1, docSize - 1);
      let insertPos = Math.min(Math.max(1, request.to), safeDocEnd);
      const expectedPrefixTail = normalizeBlockNewlines(request.prefixContext).slice(-120);
      if (expectedPrefixTail) {
        const currentPrefixNorm = normalizeBlockNewlines(
          editor.state.doc.textBetween(0, insertPos, '\n\n'),
        );
        if (!currentPrefixNorm.endsWith(expectedPrefixTail)) {
          const { text: normText, positions } = buildNormalizedTextPositionMap(editor.state.doc);
          const matchIdx = normText.indexOf(expectedPrefixTail);
          if (matchIdx < 0 || positions.length === 0) {
            setInlinePreview({
              ...inlinePreview,
              status: 'error',
              errorMessage: t('editor.aiAnchorDrift'),
            });
            return;
          }
          const lastIdx = Math.min(matchIdx + expectedPrefixTail.length - 1, positions.length - 1);
          insertPos = Math.min(positions[lastIdx]! + 1, safeDocEnd);
        }
      }
      const payload = /\r?\n/.test(generatedText) ? markdownToHtml(generatedText) : generatedText;
      editor.chain().focus().insertContentAt(insertPos, payload).run();
    } else {
      const safeDocEnd = Math.max(1, docSize - 1);
      let targetFrom = Math.min(Math.max(1, request.from), safeDocEnd);
      let targetTo = Math.min(Math.max(targetFrom, request.to), safeDocEnd);
      const normTarget = normalizeBlockNewlines(request.targetText);
      const prefixTail = normalizeBlockNewlines(request.prefixContext).slice(-40);
      const currentSliceNorm = normalizeBlockNewlines(
        editor.state.doc.textBetween(targetFrom, targetTo, '\n\n'),
      );
      const currentPrefixNorm = normalizeBlockNewlines(
        editor.state.doc.textBetween(0, targetFrom, '\n\n'),
      );
      if (
        currentSliceNorm !== normTarget ||
        (prefixTail && !currentPrefixNorm.endsWith(prefixTail))
      ) {
        const { text: normText, positions } = buildNormalizedTextPositionMap(editor.state.doc);
        let chosenIdx = -1;
        if (normTarget) {
          let searchStart = 0;
          let firstIdx = -1;
          while (searchStart <= normText.length - normTarget.length) {
            const idx = normText.indexOf(normTarget, searchStart);
            if (idx < 0) break;
            if (firstIdx < 0) firstIdx = idx;
            if (!prefixTail || normText.slice(0, idx).endsWith(prefixTail)) {
              chosenIdx = idx;
              break;
            }
            searchStart = idx + 1;
          }
          if (chosenIdx < 0 && !prefixTail) {
            chosenIdx = firstIdx;
          }
        }
        if (chosenIdx < 0 || positions.length === 0) {
          setInlinePreview({
            ...inlinePreview,
            status: 'error',
            errorMessage: t('editor.aiAnchorDrift'),
          });
          return;
        }
        targetFrom = positions[chosenIdx]!;
        const lastIdx = Math.min(chosenIdx + normTarget.length - 1, positions.length - 1);
        targetTo = positions[lastIdx]! + 1;
      }
      const payload = /\r?\n/.test(generatedText) ? markdownToHtml(generatedText) : generatedText;
      editor.chain().focus().insertContentAt({ from: targetFrom, to: targetTo }, payload).run();
    }

    setInlinePreview(null);
    flushChange();
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (!editable || !editor || editor.isDestroyed) return;
    e.preventDefault();
    let captured = readEditorSelection(editor);
    if (!captured && typeof window !== 'undefined') {
      const domText = window.getSelection()?.toString() ?? '';
      if (domText.trim()) {
        const normDom = normalizeBlockNewlines(domText);
        const range = resolveRevealRange(editor.state.doc, { line: 1, text: normDom });
        captured =
          range &&
          range.from < range.to &&
          normalizeBlockNewlines(editor.state.doc.textBetween(range.from, range.to, '\n\n')) ===
            normDom
            ? buildSelectionInfoFromDoc(editor.state.doc, range.from, range.to, domText)
            : { text: domText, from: editor.state.selection.from, to: editor.state.selection.to };
      }
    }
    setCtxMenu({ x: e.clientX, y: e.clientY, selection: captured });
  };

  const activeCtxSelection = ctxMenu?.selection ?? null;
  const hasSelection = !editor.state.selection.empty || activeCtxSelection !== null;
  const matchedCtxLocation = activeCtxSelection?.text
    ? matchLocationInSelection(activeCtxSelection.text, locationEntries)
    : null;

  const ctxItems: ContextMenuItem[] = [
    {
      type: 'item',
      label: t('editor.cut'),
      icon: 'content_cut',
      disabled: !hasSelection,
      onClick: () => {
        document.execCommand('cut');
      },
    },
    {
      type: 'item',
      label: t('editor.copy'),
      icon: 'content_copy',
      disabled: !hasSelection,
      onClick: () => {
        document.execCommand('copy');
      },
    },
    {
      type: 'item',
      label: t('editor.paste'),
      icon: 'content_paste',
      onClick: () => {
        document.execCommand('paste');
      },
    },
    {
      type: 'item',
      label: t('editor.selectAll'),
      icon: 'select_all',
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().selectAll().run();
      },
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('editor.bold'),
      icon: 'format_bold',
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleBold().run();
      },
    },
    {
      type: 'item',
      label: t('editor.italic'),
      icon: 'format_italic',
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleItalic().run();
      },
    },
    {
      type: 'item',
      label: t('editor.strikethrough'),
      icon: 'strikethrough_s',
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleStrike().run();
      },
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('editor.heading', { level: '1' }),
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleHeading({ level: 1 }).run();
      },
    },
    {
      type: 'item',
      label: t('editor.heading', { level: '2' }),
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleHeading({ level: 2 }).run();
      },
    },
    {
      type: 'item',
      label: t('editor.heading', { level: '3' }),
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleHeading({ level: 3 }).run();
      },
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('editor.bulletList'),
      icon: 'format_list_bulleted',
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleBulletList().run();
      },
    },
    {
      type: 'item',
      label: t('editor.orderedList'),
      icon: 'format_list_numbered',
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleOrderedList().run();
      },
    },
    {
      type: 'item',
      label: t('editor.quote'),
      icon: 'format_quote',
      onClick: () => {
        if (!editor.isDestroyed) editor.chain().focus().toggleBlockquote().run();
      },
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('editor.findReplace'),
      icon: 'find_replace',
      onClick: () => {
        setFindMode('find');
      },
    },
    ...(canUseInlineAi
      ? [
          { type: 'separator' } as const,
          // P0-5：无选区（光标处或章末）直接启用 AI 续写；有选区则从选区末尾续写。
          {
            type: 'item' as const,
            label: t('editor.aiContinue'),
            icon: 'auto_fix_high',
            disabled: false,
            onClick: () => {
              void triggerInlineAi('continue', activeCtxSelection ?? undefined);
            },
          },
          {
            type: 'item' as const,
            label: t('editor.aiRewrite'),
            icon: 'edit',
            disabled: !hasSelection,
            onClick: () => {
              void triggerInlineAi('rewrite', activeCtxSelection ?? undefined);
            },
          },
          {
            type: 'item' as const,
            label: t('editor.aiExpand'),
            icon: 'add',
            disabled: !hasSelection,
            onClick: () => {
              void triggerInlineAi('expand', activeCtxSelection ?? undefined);
            },
          },
          {
            type: 'item' as const,
            label: t('editor.aiPolish'),
            icon: 'auto_awesome',
            disabled: !hasSelection,
            onClick: () => {
              void triggerInlineAi('polish', activeCtxSelection ?? undefined);
            },
          },
          ...(onSelectionAction
            ? [
                {
                  type: 'item' as const,
                  label: t('editor.aiReview'),
                  icon: 'rate_review',
                  disabled: !hasSelection,
                  onClick: () => {
                    const sel = activeCtxSelection ?? readEditorSelection(editor);
                    if (sel?.text) onSelectionAction('review', sel);
                  },
                },
                {
                  type: 'item' as const,
                  label: t('editor.addToAgent'),
                  icon: 'attach_file',
                  disabled: !hasSelection,
                  onClick: () => {
                    const sel = activeCtxSelection ?? readEditorSelection(editor);
                    if (sel?.text) onSelectionAction('attach', sel);
                  },
                },
              ]
            : []),
        ]
      : []),
    ...(matchedCtxLocation && ctxMenu
      ? [
          { type: 'separator' as const },
          {
            type: 'item' as const,
            label: t('writing.atlasLocation.contextMenuViewCard', {
              name: matchedCtxLocation.name,
            }),
            icon: 'info',
            onClick: () => {
              setActiveLocationCard({
                entry: matchedCtxLocation,
                x: ctxMenu.x,
                y: ctxMenu.y,
              });
            },
          },
        ]
      : []),
    ...(extraContextItems ?? []),
  ];

  const inlineDiffTokens =
    inlinePreview?.status === 'ready' &&
    inlinePreview.generatedText &&
    inlinePreview.request.mode !== 'continue'
      ? diffLineWords(inlinePreview.request.targetText, inlinePreview.generatedText)
      : null;

  return (
    <div
      ref={wrapperRef}
      className={`tiptap-wrapper${flush ? ' tiptap-wrapper--flush' : ''}`}
      data-location-hints={locationHintsEnabled ? 'on' : 'off'}
      data-large-doc-safe-mode={largeDocSafeMode ? 'true' : undefined}
      onContextMenu={handleContextMenu}
      onCompositionStartCapture={() => {
        isComposingRef.current = true;
      }}
      onCompositionEndCapture={finishComposition}
    >
      {!disableFind && findMode && (
        <FindReplaceBar initialMode={findMode} adapter={findAdapter} onClose={handleFindClose} />
      )}
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={ctxItems}
          onClose={() => setCtxMenu(null)}
        />
      )}
      {bubbleMenu && editable && (
        <BubbleToolbar
          editor={editor}
          aiBusy={aiPreviewBusy}
          onInlineAi={(mode, sel, customInstruction) => {
            void triggerInlineAi(mode, sel, customInstruction);
          }}
        />
      )}
      {editable && (
        <div className="tiptap-toolbar" role="toolbar" aria-label="Formatting">
          {([1, 2, 3] as HeadingLevel[]).map((level) => (
            <button
              key={`h${level}`}
              type="button"
              className={`tiptap-toolbar-btn${editor.isActive('heading', { level }) ? ' is-active' : ''}`}
              onClick={() => {
                if (!editor.isDestroyed) editor.chain().focus().toggleHeading({ level }).run();
              }}
              title={t('editor.heading', { level: String(level) })}
            >
              H{level}
            </button>
          ))}
          <span className="tiptap-toolbar-divider" />
          {menuItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`tiptap-toolbar-btn${editor.isActive(item.activeName) ? ' is-active' : ''}`}
              onClick={() => {
                if (!editor.isDestroyed) item.run(editor);
              }}
              title={t(item.i18nKey)}
            >
              <FluentIcon name={item.icon} />
            </button>
          ))}
          {canUseInlineAi && (
            <>
              <span className="tiptap-toolbar-divider" />
              <button
                type="button"
                className="tiptap-toolbar-ai-btn"
                data-testid="tiptap-ai-continue-btn"
                disabled={aiPreviewBusy}
                title={t('editor.aiContinueTooltip')}
                onClick={() => {
                  void triggerInlineAi('continue');
                }}
              >
                <FluentIcon name="sparkle" width={13} height={13} />
                <span>{t('editor.aiContinue')}</span>
              </button>
              <NextBeatCardsTriggerButton
                busy={aiPreviewBusy || nextBeats.busy}
                onClick={() => void nextBeats.request()}
                t={t}
              />
            </>
          )}
          {locationEntries.length > 0 && (
            <>
              <span className="tiptap-toolbar-divider" />
              <button
                type="button"
                className={`tiptap-toolbar-location-toggle${locationHintsEnabled ? ' is-active' : ''}`}
                aria-pressed={locationHintsEnabled}
                data-testid="tiptap-location-hints-toggle"
                title={
                  locationHintsEnabled
                    ? t('writing.atlasLocation.hintsToggleTooltipOn', {
                        mod: formatPrimaryModLabel(),
                      })
                    : t('writing.atlasLocation.hintsToggleTooltipOff', {
                        mod: formatPrimaryModLabel(),
                      })
                }
                onClick={() => {
                  setLocationHintsEnabled((prev) => {
                    const next = !prev;
                    if (!next) {
                      clearLocationHoverTimer();
                      setActiveLocationCard(null);
                    }
                    return next;
                  });
                }}
              >
                <LocationRegular aria-hidden="true" width={13} height={13} />
                <span>{t('writing.atlasLocation.hintsToggleLabel')}</span>
              </button>
            </>
          )}
        </div>
      )}
      {nextBeats.popoverProps && <NextBeatCardsPopover {...nextBeats.popoverProps} t={t} />}
      {inlinePreview && (
        <div
          className="inline-ai-preview-bar"
          role="region"
          aria-label={t(inlinePreviewTitleKey(inlinePreview.request.mode))}
          data-testid="inline-ai-preview"
          data-inline-ai-status={inlinePreview.status}
        >
          <div className="inline-ai-preview-head">
            <span className="inline-ai-preview-title">
              <FluentIcon name="sparkle" width={14} height={14} />
              <span>{t(inlinePreviewTitleKey(inlinePreview.request.mode))}</span>
            </span>
            <div className="inline-ai-preview-actions">
              {inlinePreview.status === 'loading' && (
                <Button
                  size="small"
                  appearance="subtle"
                  data-testid="inline-ai-cancel-btn"
                  onClick={handleCancelOrRejectInlineAi}
                >
                  {t('editor.aiCancel')}
                </Button>
              )}
              {inlinePreview.status === 'ready' && (
                <>
                  <Button
                    size="small"
                    appearance="primary"
                    data-testid="inline-ai-accept-btn"
                    onClick={handleAcceptInlineAi}
                  >
                    {t('editor.aiAccept')}
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid="inline-ai-reject-btn"
                    onClick={handleCancelOrRejectInlineAi}
                  >
                    {t('editor.aiReject')}
                  </Button>
                </>
              )}
              {inlinePreview.status === 'error' && (
                <>
                  {onSelectionAction && (
                    <Button
                      size="small"
                      appearance="subtle"
                      data-testid="inline-ai-send-chat-btn"
                      onClick={() => {
                        onSelectionAction(
                          inlinePreview.request.mode,
                          buildSelectionInfoFromInlineRequest(inlinePreview.request),
                        );
                        setInlinePreview(null);
                      }}
                    >
                      {t('editor.aiSendToChat')}
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid="inline-ai-reject-btn"
                    onClick={handleCancelOrRejectInlineAi}
                  >
                    {t('editor.aiReject')}
                  </Button>
                </>
              )}
            </div>
          </div>

          {inlinePreview.status === 'loading' && (
            <p className="inline-ai-preview-status">{t('editor.aiGenerating')}</p>
          )}

          {inlinePreview.status === 'error' && (
            <FieldError className="inline-ai-preview-error" role="alert">
              {inlinePreview.errorMessage}
            </FieldError>
          )}

          {inlinePreview.status === 'ready' && inlinePreview.generatedText && (
            <div className="inline-ai-preview-diff" data-testid="inline-ai-preview-diff">
              {inlinePreview.request.mode === 'continue' ? (
                <ins className="inline-ai-diff-ins">{inlinePreview.generatedText}</ins>
              ) : (
                (inlineDiffTokens ?? []).map((tok, idx) => {
                  if (tok.kind === 'remove') {
                    return (
                      <del key={idx} className="inline-ai-diff-del">
                        {tok.token.text}
                      </del>
                    );
                  }
                  if (tok.kind === 'add') {
                    return (
                      <ins key={idx} className="inline-ai-diff-ins">
                        {tok.token.text}
                      </ins>
                    );
                  }
                  return <span key={idx}>{tok.token.text}</span>;
                })
              )}
            </div>
          )}
        </div>
      )}
      <div
        ref={proseHostRef}
        className="tiptap-prose-host"
        onMouseMove={
          !largeDocSafeMode && (locationHintsEnabled || characterLoreIndex.bindings.length > 0)
            ? handleProseMouseMove
            : undefined
        }
        onMouseLeave={
          !largeDocSafeMode && (locationHintsEnabled || characterLoreIndex.bindings.length > 0)
            ? handleProseMouseLeave
            : undefined
        }
        onKeyDown={
          !largeDocSafeMode && characterLoreIndex.bindings.length > 0
            ? handleProseKeyDown
            : undefined
        }
        onClick={!largeDocSafeMode && locationHintsEnabled ? handleProseClick : undefined}
      >
        <EditorContent editor={editor} className="tiptap-content" />
        <TiptapGlidingCaret
          editor={editor}
          hostRef={proseHostRef}
          editable={editable && !largeDocSafeMode}
          isComposingRef={isComposingRef}
        />
      </div>
      {activeCharacterLore && (
        <EditorHoverLoreTooltip
          ref={characterLorePopoverRef}
          entry={activeCharacterLore.hit.entry}
          x={activeCharacterLore.x}
          y={activeCharacterLore.y}
          matchedTerm={activeCharacterLore.hit.matchedTerm}
          matchedHiddenMasquerade={activeCharacterLore.hit.matchedHiddenMasquerade}
          onClose={dismissCharacterLore}
          onOpenCard={activeProjectPath ? handleOpenCharacterSettingCard : undefined}
          onMouseEnter={() => {
            isHoveringLoreCardRef.current = true;
            clearCharacterLoreCloseTimer();
          }}
          onMouseLeave={() => {
            isHoveringLoreCardRef.current = false;
            scheduleCharacterLoreClose();
          }}
          t={t}
        />
      )}
      {activeLocationCard && (
        <div
          ref={locationPopoverRef}
          className="closure-acrylic tiptap-location-popover"
          role="region"
          aria-label={activeLocationCard.entry.name}
          data-testid="editor-location-popover"
          style={{
            left: `${Math.max(12, Math.min(activeLocationCard.x + 8, (typeof window !== 'undefined' ? window.innerWidth : 1024) - 276))}px`,
            top: `${Math.max(12, Math.min(activeLocationCard.y + 12, (typeof window !== 'undefined' ? window.innerHeight : 768) - 180))}px`,
          }}
        >
          <div className="tiptap-location-popover__head">
            <div className="tiptap-location-popover__title-wrap">
              <LocationRegular aria-hidden="true" width={14} height={14} />
              <strong className="tiptap-location-popover__title">
                {activeLocationCard.entry.name}
              </strong>
              <span
                className={`tiptap-location-popover__badge${activeLocationCard.entry.mapped ? ' is-mapped' : ''}`}
              >
                {activeLocationCard.entry.mapped
                  ? t('writing.atlasLocation.cardMappedBadge')
                  : t('writing.atlasLocation.cardUnmappedBadge')}
              </span>
            </div>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" width={12} height={12} />}
              aria-label={t('writing.atlasLocation.cardCloseAria')}
              onClick={() => setActiveLocationCard(null)}
            />
          </div>
          {activeLocationCard.entry.mapTitle && (
            <p className="tiptap-location-popover__meta">
              {t('writing.atlasLocation.cardMapPrefix', {
                map: activeLocationCard.entry.mapTitle,
              })}
              {typeof activeLocationCard.entry.neighborCount === 'number'
                ? ` · ${t('writing.atlasLocation.cardNeighborsSummary', {
                    count: activeLocationCard.entry.neighborCount,
                  })}`
                : ''}
            </p>
          )}
          {activeLocationCard.entry.mapped && (
            <p className="tiptap-location-popover__meta">
              {activeLocationCard.entry.fogVisibility === 'secret_author_only'
                ? t('writing.atlasLocation.cardStatusSecret')
                : activeLocationCard.entry.damageSummary ||
                    (activeLocationCard.entry.storyState &&
                      /destroy|damage|ruin|burn|毁|损/i.test(activeLocationCard.entry.storyState))
                  ? t('writing.atlasLocation.cardStatusDamaged')
                  : t('writing.atlasLocation.cardStatusIntact')}
            </p>
          )}
          <p className="tiptap-location-popover__desc">
            {activeLocationCard.entry.description || t('writing.atlasLocation.cardNoDesc')}
          </p>
          {activeProjectPath &&
            (activeLocationCard.entry.objectId || activeLocationCard.entry.cardId) && (
              <div className="tiptap-location-popover__actions">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<OpenRegular />}
                  iconPosition="after"
                  data-testid="editor-location-focus-atlas"
                  onClick={() => handleFocusLocationInAtlas(activeLocationCard.entry)}
                >
                  {t('writing.atlasLocation.cardFocusAtlasBtn')}
                </Button>
              </div>
            )}
        </div>
      )}
    </div>
  );
}
