import { recallNativeEntryId } from './useWorkbenchRecall';
import {
  Fragment,
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useEffect,
  createContext,
  useContext,
  type MutableRefObject,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { CopyIconButton, GlidingStreamCaret, SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { openExternalLink } from '../../shared/api/usagePanel';
import { readFile } from '../../shared/api/filesystem';
import { normalizePath } from '../../shared/utils/paths';
import { parseSafeAgentMarkdownHref } from './agentMarkdownLinks';
import type { AgentMessage } from '../../shared/store/agentSlice';
import { nativeForkTarget } from '../../shared/store/agentSessionHelpers';
import type { ImageAttachment } from '@closure/shared-contracts';
import type { Attachment, SelectionAttachment } from '../../shared/types/attachment';
import { chatImageAbsolutePath } from '../../shared/api/chatImages';
import { modelDisplayName } from '../../shared/model/modelDisplay';
import { renderNativeOutcomeErrorMessage } from '../../shared/utils/agentErrorDisplay';
import {
  extractBakedUserAttachmentPrefix,
  mergeUserMessageReferences,
} from '../../shared/utils/userAttachmentPrefix';
import { AgentToolCard } from './AgentToolCard';
export const ManuscriptOriginContext = createContext<string | undefined>(undefined);
import { DispatchDraftCard, dispatchDraftBadgeKey } from './DispatchDraftCard';
import { ChainDirectiveCard, parseChainDirectiveJson } from './ChainDirectiveCard';
import { ReviewFindingsCard, extractReaderAuditFindings } from './ReviewFindingsCard';
import { Collapsible } from '../../shared/components/Collapsible';
import { toolPresentation, toolLabel, roleLabel, parseChildTag } from './toolMeta';
import { useAgyBridgeLaneActive } from './useAgyBridgeLane';
import { useTypewriter } from './useTypewriter';
import {
  appendActiveStreamTextInPlace,
  closeIncompleteMarkdownForStream,
  extractPureTrailingTextAppend,
  injectActiveBlockStreamAnchor,
  pruneSettledStreamSpans,
  renderAgentMessageMarkdown,
  sanitizeAgentDisplayContent,
  snapshotLiveFreshSpans,
  splitStreamingMarkdownBlocks,
  syncCaretAnchorInPlace,
  type ActiveFreshSpanSpec,
} from './markdown';
import { useSmoothReveal } from './useSmoothReveal';
import { AgentFluentIcon } from './fluentAgentIcons';
import {
  STREAM_CHUNK_LIFETIME_MS,
  useStreamChunks,
  type StreamChunk,
  type StreamChunkEffect,
  type StreamFreshTiming,
} from './useStreamChunks';
import { useLeaderDisplayName } from './useLeaderDisplayName';
import type { TurnNarrativeReadSummary } from './narrativeReadUsage';
import { NarrativeTurnReadSummaryView } from './NarrativeReadUsageView';
import { DeepInquiryProposalCard, extractDeepInquiryProposals } from './DeepInquiryProposalCard';
import { InlineCardOwnerBoard, extractCardBoardView } from './InlineCardOwnerBoard';
import { SafeDeleteProposalCard, extractSafeDeleteProposal } from './SafeDeleteProposalCard';
import {
  AuthorOpinionReceiptPill,
  extractMessageOpinionReceipt,
  type AuthorOpinionReceiptPayload,
} from './AuthorOpinionReceiptPill';
import {
  hasSafeRenameAndUndoBridge,
  listTurnWriteJournals,
  type TurnWriteEntryDto,
} from '../../shared/api/cocreationKernel';
import { AgentMessageUndoSlot } from '../cocreation/AgentCocreationSlot';
import { callDesktopOptional } from '../../shared/api/callDesktop';

type Props = {
  manuscriptSessionId?: string;
  message: AgentMessage;
  onOpenRecall?: (entryId: string, trigger?: HTMLButtonElement | null) => void;
  isLatest?: boolean;
  /** Leader prose-only mode: process steps live in turn trace; child messages still render full steps. */
  proseOnly?: boolean;
  /** True only for trailing pure-dialogue messages eligible for truncation. */
  canTruncateFrom?: boolean;
  /** Parameterized by messageId so AgentMessages passes a stable callback reference. */
  onTruncateFrom?: (messageId: string) => void;
  /** Tool call IDs already rendered as result cards; matching pending badges are hidden. */
  resolvedToolCallIds?: ReadonlySet<string>;
  /** Play a one-shot enter animation for newly appended messages (skipped on initial/batch load). */
  enter?: boolean;
  turnNarrativeRead?: TurnNarrativeReadSummary;
  suppressDeepInquiryProposal?: boolean;
  suppressNativeOutcome?: boolean;
  opinionReceipt?: AuthorOpinionReceiptPayload | null;
};

/** Render settled tail text as plain nodes and fresh chunks inside animated reveal spans. */
function renderStreamChunks(chunks: StreamChunk[], effect?: StreamChunkEffect) {
  const useRevealMask =
    effect !== undefined && effect !== 'none' && effect !== 'fade' && effect !== 'glow-soft';
  const freshClass = useRevealMask
    ? 'stream-chunk closure-stream-reveal is-fresh'
    : 'stream-chunk is-fresh';
  return chunks.map((c) =>
    c.fresh ? (
      <span key={`f${c.key}`} className={freshClass}>
        {c.text}
      </span>
    ) : (
      <Fragment key={`s${c.key}`}>{c.text}</Fragment>
    ),
  );
}

const ACTIVE_STREAM_MAX_FRESH_SPANS = 24;
const STARDUST_SPARK_INTERVAL_MS = 140;

function streamNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Incremental active-block streaming markdown host.
 *
 * When a new frame only appends plain text to the deepest trailing text node
 * (proven by `extractPureTrailingTextAppend`), appends a fresh
 * `<span class="stream-chunk closure-stream-reveal is-fresh">` in place right
 * before the caret anchor without rebuilding DOM — so every 220ms L->R wipe
 * plays smoothly from 0% to 100% behind the gliding caret. When Markdown syntax
 * structure changes require rebuilding HTML, surviving fresh spans resume
 * seamlessly via negative `animation-delay`.
 */
const ActiveStreamingBlock = memo(function ActiveStreamingBlock({
  activeBlock,
  effect,
  includeCaretAnchor,
  freshTimings,
}: {
  activeBlock: string;
  effect: StreamChunkEffect;
  includeCaretAnchor: boolean;
  freshTimings: readonly StreamFreshTiming[];
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const prevBaseHtmlRef = useRef<string | null>(null);
  const prevActiveBlockRef = useRef<string>('');
  const prevEffectRef = useRef<StreamChunkEffect>(effect);
  const lastSparkAtRef = useRef<number>(-Infinity);
  const pruneTimerRef = useRef<number | null>(null);

  const schedulePrune = useCallback((lifetimeMs: number) => {
    if (pruneTimerRef.current !== null) {
      window.clearTimeout(pruneTimerRef.current);
      pruneTimerRef.current = null;
    }
    const el = containerRef.current;
    if (!el || lifetimeMs <= 0) return;
    const nextDelay = pruneSettledStreamSpans(
      el,
      streamNowMs(),
      lifetimeMs,
      ACTIVE_STREAM_MAX_FRESH_SPANS,
    );
    if (nextDelay > 0) {
      pruneTimerRef.current = window.setTimeout(() => {
        pruneTimerRef.current = null;
        schedulePrune(lifetimeMs);
      }, nextDelay + 12);
    }
  }, []);

  useEffect(
    () => () => {
      if (pruneTimerRef.current !== null) {
        window.clearTimeout(pruneTimerRef.current);
        pruneTimerRef.current = null;
      }
    },
    [],
  );

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const closed = closeIncompleteMarkdownForStream(activeBlock);
    const nextBaseHtml = renderAgentMessageMarkdown(closed);
    const now = streamNowMs();
    const lifetimeMs = STREAM_CHUNK_LIFETIME_MS[effect] ?? 0;
    const animate = effect !== 'none' && lifetimeMs > 0;
    const useRevealMask = effect !== 'none' && effect !== 'fade';

    const prevBaseHtml = prevBaseHtmlRef.current;
    const prevBlock = prevActiveBlockRef.current;
    const effectChanged = prevEffectRef.current !== effect;

    if (prevBaseHtml !== null && !effectChanged) {
      if (nextBaseHtml === prevBaseHtml) {
        syncCaretAnchorInPlace(el, includeCaretAnchor);
        if (!animate) {
          pruneSettledStreamSpans(el, now, 0, 0);
        } else {
          schedulePrune(lifetimeMs);
        }
        prevActiveBlockRef.current = activeBlock;
        return;
      }

      const pureAppend = extractPureTrailingTextAppend(prevBaseHtml, nextBaseHtml);
      if (pureAppend !== null) {
        const shouldSpark =
          animate &&
          effect === 'stardust' &&
          now - lastSparkAtRef.current >= STARDUST_SPARK_INTERVAL_MS;
        const ok = appendActiveStreamTextInPlace(el, {
          text: pureAppend,
          now,
          animate,
          useRevealMask,
          withSpark: shouldSpark,
          includeCaretAnchor,
        });
        if (ok) {
          if (shouldSpark) lastSparkAtRef.current = now;
          prevBaseHtmlRef.current = nextBaseHtml;
          prevActiveBlockRef.current = activeBlock;
          if (animate) {
            schedulePrune(lifetimeMs);
          } else {
            pruneSettledStreamSpans(el, now, 0, 0);
          }
          return;
        }
      }
    }

    // Structural rebuild path (initial mount, Markdown construct open/close, block change, or effect switch).
    let freshSpans: ActiveFreshSpanSpec[] = [];
    if (animate) {
      if (prevBaseHtml !== null && !effectChanged) {
        // Carry over live playing spans with their exact elapsed time so negative delay resumes seamlessly.
        const live = snapshotLiveFreshSpans(el, now, lifetimeMs);
        const rawDelta = activeBlock.startsWith(prevBlock)
          ? activeBlock.slice(prevBlock.length)
          : '';
        if (rawDelta.length > 0 && rawDelta.length <= 48) {
          const shouldSpark =
            effect === 'stardust' && now - lastSparkAtRef.current >= STARDUST_SPARK_INTERVAL_MS;
          if (shouldSpark) lastSparkAtRef.current = now;
          live.push({ text: rawDelta, bornAt: now, elapsedMs: 0, withSpark: shouldSpark });
        }
        freshSpans = live;
      } else if (freshTimings.length > 0) {
        freshSpans = freshTimings
          .filter((item) => item.elapsedMs < lifetimeMs)
          .map((item, idx, arr) => ({
            text: item.text,
            bornAt: item.bornAt,
            elapsedMs: item.elapsedMs,
            withSpark: effect === 'stardust' && idx === arr.length - 1 && item.elapsedMs < 60,
          }));
      }
    }

    el.innerHTML = injectActiveBlockStreamAnchor(nextBaseHtml, {
      includeCaretAnchor,
      freshSpans,
      useRevealMask,
    });
    prevBaseHtmlRef.current = nextBaseHtml;
    prevActiveBlockRef.current = activeBlock;
    prevEffectRef.current = effect;
    if (animate) {
      schedulePrune(lifetimeMs);
    }
  }, [activeBlock, effect, includeCaretAnchor, freshTimings, schedulePrune]);

  return <div ref={containerRef} className="agent-msg-md-active" data-effect={effect} />;
});

const SettledMarkdownBlock = memo(function SettledMarkdownBlock({ content }: { content: string }) {
  const html = useMemo(() => renderAgentMessageMarkdown(content), [content]);
  return <div className="agent-msg-md-block" dangerouslySetInnerHTML={{ __html: html }} />;
});

/** 消息时间（hover 显示）：createdAt 兼容秒/毫秒两种口径；无效值不渲染。 */
function formatMessageTime(
  createdAt: number | undefined,
  locale: string | undefined,
): { label: string; iso: string } | null {
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt <= 0) return null;
  const ms = createdAt < 1e12 ? createdAt * 1000 : createdAt;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return {
      label: date.toLocaleTimeString(locale ?? undefined, { hour: '2-digit', minute: '2-digit' }),
      iso: date.toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * 工作台 v2：悬停才出现的一行元信息（`模型 · 时间 · 本次依据 · 复制 · 从此分支 · 从此截断`）。
 * 信息项之间以「·」分隔，动作项为文字按钮；`:hover` / `:focus-within` 显现（CSS）。
 */
function MessageMetaLine({
  info,
  actions,
  className,
}: {
  info: ReactNode[];
  actions: ReactNode[];
  className?: string;
}) {
  if (info.length === 0 && actions.length === 0) return null;
  return (
    <div className={`agent-msg-meta${className ? ` ${className}` : ''}`}>
      {info.map((node, i) => (
        <Fragment key={`info-${i}`}>
          {i > 0 && (
            <span className="agent-msg-meta-sep" aria-hidden="true">
              {'·'}
            </span>
          )}
          {node}
        </Fragment>
      ))}
      {info.length > 0 && actions.length > 0 && (
        <span className="agent-msg-meta-sep" aria-hidden="true">
          {'·'}
        </span>
      )}
      {actions}
    </div>
  );
}

async function copyMessageText(text: string, t: (k: string) => string): Promise<boolean> {
  const { showToast } = useToastStore.getState();
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
    showToast(t('agent.meta.copyFailed'), 'error');
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(t('agent.meta.copied'), 'success', 1500);
    return true;
  } catch {
    showToast(t('agent.meta.copyFailed'), 'error');
    return false;
  }
}

function attachmentIcon(type: Attachment['type']): string {
  if (type === 'chapter') return 'description';
  if (type === 'session') return 'history';
  return 'insert_drive_file';
}

/** Image attachment thumbnail: uses optimistic dataUrl or lazy-loads from project path. */
function ImageReferenceThumb({
  image,
  dataUrl,
  t,
}: {
  image: ImageAttachment;
  dataUrl?: string;
  t: (k: string) => string;
}) {
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(dataUrl ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (dataUrl) {
      setLoadedUrl(dataUrl);
      return;
    }
    setLoadedUrl(null);
    if (!projectPath) return;
    let cancelled = false;
    const fullPath = chatImageAbsolutePath(projectPath, image.path);
    void (async () => {
      try {
        const payload = await callDesktopOptional('fs', 'readFileBinary', fullPath);
        if (cancelled) return;
        if (payload?.base64) {
          setLoadedUrl(`data:${payload.mimeType};base64,${payload.base64}`);
        } else {
          setFailed(true);
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dataUrl, projectPath, image.path]);

  return (
    <span className="agent-msg-image-thumb" title={image.label} role="img" aria-label={image.label}>
      {loadedUrl ? (
        <img src={loadedUrl} alt={image.label} />
      ) : failed ? (
        <span className="agent-msg-image-thumb-fallback">
          <AgentFluentIcon name="broken_image" />
          {t('agent.imageThumbLoadFailed')}
        </span>
      ) : (
        <span className="agent-msg-image-thumb-loading">
          <AgentFluentIcon
            name="progress_activity"
            className="agent-upload-spin closure-agent-spin"
          />
          {t('agent.imageThumbLoading')}
        </span>
      )}
    </span>
  );
}

/**
 * Compact citation chip for a pinned selection — a pointer to what the message
 * referenced, not a re-display of the full passage (the full text already went
 * to the model via the runtime). The quote marks are component-owned and the
 * inner text is truncated, so they stay balanced; the old chip showed the
 * `format_quote` glyph (a lone opening-quote icon) which read as an unbalanced
 * quote. Full text is available on hover.
 */
function SelectionReferenceChip({ ref }: { ref: SelectionAttachment }) {
  const raw = (ref.text ?? ref.label).replace(/\s+/g, ' ').trim();
  const preview = raw.length > 24 ? `${raw.slice(0, 24)}…` : raw;
  return (
    <span
      className="agent-attachment-chip agent-attachment-chip-quote"
      title={ref.text ?? ref.label}
    >
      <span className="agent-attachment-quote-text">“{preview}”</span>
    </span>
  );
}

/** Collapsible reasoning trace: auto-expands while streaming, lazy-mounts history in viewport. */
export function ReasoningFold({
  reasoning,
  streaming,
  defaultOpen,
  revealed: revealedProp,
  effect: effectProp,
  t: tProp,
}: {
  reasoning: string;
  streaming: boolean;
  defaultOpen?: boolean;
  revealed?: boolean;
  effect?: StreamChunkEffect;
  t?: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const storeEffect = useAppStore((s) => s.streamTextEffect);
  const streamCursorBlink = useAppStore((s) => s.streamCursorBlink !== false);
  const streamRevealTick = useAppStore((s) => s.streamRevealTick);
  const lastRevealTickRef = useRef(streamRevealTick);
  const localRevealRef = useRef(false);
  if (streamRevealTick !== lastRevealTickRef.current) {
    lastRevealTickRef.current = streamRevealTick;
    if (streaming) localRevealRef.current = true;
  }
  const { t: i18nT } = useI18n(resolvedLocale);
  const t = tProp ?? i18nT;
  const effect = effectProp ?? storeEffect ?? 'glow';
  const revealed = revealedProp ?? localRevealRef.current;
  // #23：open 初值 = defaultOpen ?? streaming——可显式指定默认收起，未指定时流式展开、历史收起。
  const [open, setOpen] = useState(defaultOpen ?? streaming);
  // #23：settle 自动收起——仅当用户从未手动开关过（显式选择优先于默认策略）。
  const userToggledRef = useRef(false);
  const wasStreamingRef = useRef(streaming);
  useEffect(() => {
    if (wasStreamingRef.current && !streaming && !userToggledRef.current) setOpen(false);
    wasStreamingRef.current = streaming;
  }, [streaming]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  // CR-2：视口闩锁——历史消息进视口前不挂正文；streaming 消息豁免（初始即 true）。
  const [inView, setInView] = useState(streaming);
  useEffect(() => {
    if (streaming) setInView(true);
  }, [streaming]);
  useEffect(() => {
    if (streaming || inView) return;
    if (typeof IntersectionObserver === 'undefined') {
      // 环境无 IO（jsdom 等）——退化为直接挂载，行为不劣于旧实现。
      setInView(true);
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setInView(true);
      },
      { rootMargin: '200px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [streaming, inView]);
  // R2 #11② 内层：贴底跟随开关——onScroll 按距底距离维护（>40px 暂停，≤40px 恢复）。
  const followRef = useRef(true);
  // R2 #11④ 追加（用户复测：平滑出字在思考过程里没生效）：思考体接同一 displayLen 动画轨。
  // body 是纯文本（pre-wrap）无需 MD 头尾两层——直接 slice 即逐字生长；终帧/直出/
  // reduced-motion 由 useSmoothReveal 的拉满路径收敛（与正文轨同语义）。
  const displayLen = useSmoothReveal(reasoning, { active: streaming, revealed });
  const visibleReasoning = streaming ? reasoning.slice(0, displayLen) : reasoning;
  // 推理区与全局出字特效（glow / ink / stardust / none）统一，不占并行名额（track:false）。
  const reasoningStream = useStreamChunks(visibleReasoning, 0, {
    effect,
    active: streaming,
    revealed,
    track: false,
  });
  useRafAutoScrollBottom(bodyRef, followRef, visibleReasoning, streaming && open);
  const handleBodyScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
  };
  const bodyId = useId();
  const showBody = open && (streaming || inView);
  return (
    <div
      ref={hostRef}
      className={[
        'agent-reasoning',
        'agent-card',
        streaming ? 'agent-reasoning--streaming' : '',
        open ? 'agent-reasoning--open' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <button
        type="button"
        className="agent-reasoning-header"
        onClick={() => {
          // #23：手动开关即显式选择——settle 不再自动收起。
          userToggledRef.current = true;
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-controls={showBody ? bodyId : undefined}
      >
        <StatusIndicator
          status={streaming ? 'running' : 'success'}
          static
          className="agent-trace-status"
        />
        <span className="agent-reasoning-title">
          {t('agent.reasoningSummary', { count: reasoning.length })}
        </span>
        {streaming && streamCursorBlink && (
          <span
            className="agent-reasoning-shimmer closure-agent-reasoning-shimmer"
            aria-hidden="true"
          />
        )}
        <FluentIcon name="chevronRight" className="agent-reasoning-chevron" />
      </button>
      <SpringCollapse open={showBody} id={bodyId} className="agent-collapse-host">
        <div
          ref={bodyRef}
          className={`agent-reasoning-body${streaming ? ' agent-msg-md--streaming' : ''}`}
          data-effect={streaming ? reasoningStream.effect : undefined}
          onScroll={handleBodyScroll}
        >
          <span
            className="agent-stream-tail closure-stream-tail"
            data-effect={reasoningStream.effect}
          >
            {renderStreamChunks(reasoningStream.chunks, reasoningStream.effect)}
          </span>
        </div>
      </SpringCollapse>
    </div>
  );
}

export function ReasoningBody({ reasoning, streaming }: { reasoning: string; streaming: boolean }) {
  const streamTextEffect = useAppStore((s) => s.streamTextEffect);
  const streamRevealTick = useAppStore((s) => s.streamRevealTick);
  const lastRevealTickRef = useRef(streamRevealTick);
  const revealRef = useRef(false);
  if (streamRevealTick !== lastRevealTickRef.current) {
    lastRevealTickRef.current = streamRevealTick;
    if (streaming) revealRef.current = true;
  }
  const bodyRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const displayLen = useSmoothReveal(reasoning, { active: streaming, revealed: revealRef.current });
  const visibleReasoning = streaming ? reasoning.slice(0, displayLen) : reasoning;
  const reasoningStream = useStreamChunks(visibleReasoning, 0, {
    effect: streamTextEffect ?? 'glow',
    active: streaming,
    revealed: revealRef.current,
    track: false,
  });
  useRafAutoScrollBottom(bodyRef, followRef, visibleReasoning, streaming);
  const handleBodyScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
  };
  return (
    <div
      ref={bodyRef}
      className={`agent-reasoning-body${streaming ? ' agent-msg-md--streaming' : ''}`}
      data-effect={streaming ? reasoningStream.effect : undefined}
      onScroll={handleBodyScroll}
    >
      <span className="agent-stream-tail closure-stream-tail" data-effect={reasoningStream.effect}>
        {renderStreamChunks(reasoningStream.chunks, reasoningStream.effect)}
      </span>
    </div>
  );
}

function useRafAutoScrollBottom(
  ref: RefObject<HTMLDivElement | null>,
  followRef: MutableRefObject<boolean>,
  dep: string,
  enabled: boolean,
): void {
  const rafRef = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled || !followRef.current) {
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }
    if (typeof requestAnimationFrame !== 'function') {
      const el = ref.current;
      if (el) el.scrollTop = el.scrollHeight;
      return;
    }
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const el = ref.current;
      if (followRef.current && el) el.scrollTop = el.scrollHeight;
    });
  }, [dep, enabled, followRef, ref]);
  useEffect(
    () => () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    },
    [],
  );
}

function AgentMessageItemImpl({
  message,
  isLatest,
  proseOnly,
  canTruncateFrom,
  onTruncateFrom,
  resolvedToolCallIds,
  enter,
  onOpenRecall,
  manuscriptSessionId,
  turnNarrativeRead,
  suppressDeepInquiryProposal = false,
  suppressNativeOutcome = false,
  opinionReceipt,
}: Props) {
  const groupedManuscriptSessionId = useContext(ManuscriptOriginContext);
  const originSessionId = manuscriptSessionId ?? groupedManuscriptSessionId;
  const {
    resolvedLocale,
    modelConfigForBadge,
    streamTextEffect,
    streamCursorBlink,
    agentCreationMode,
    currentProjectPath,
    agentSessionId,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      streamTextEffect: s.streamTextEffect,
      streamCursorBlink: s.streamCursorBlink !== false,
      modelConfigForBadge: s.modelConfig as
        | import('@closure/shared-contracts').ModelConfig
        | undefined,
      agentCreationMode: s.agentCreationMode === true,
      currentProjectPath: s.currentProject?.path ?? '',
      agentSessionId: s.agentSessionId ?? '',
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const leaderDisplayName = useLeaderDisplayName(t);
  const forkAgentMessage = useAppStore((state) => state.forkAgentMessage);
  const forking = useAppStore((state) => state.forkingSessionId !== null);
  const canFork = useAppStore((state) => nativeForkTarget(state, message).ok);
  const forkButton = canFork ? (
    <Button
      appearance="transparent"
      size="small"
      key="fork"
      type="button"
      className="agent-msg-meta-btn agent-msg-fork"
      disabled={forking}
      title={t('agent.forkFromHereHint')}
      aria-label={t('agent.forkFromHere')}
      onClick={() => {
        void forkAgentMessage(message.id);
      }}
    >
      {t(forking ? 'agent.forkCreating' : 'agent.meta.fork')}
    </Button>
  ) : null;
  const truncateButton =
    canTruncateFrom && onTruncateFrom ? (
      <Button
        appearance="transparent"
        size="small"
        key="truncate"
        type="button"
        className="agent-msg-meta-btn agent-msg-truncate"
        title={t('agent.truncateFromHereHint')}
        aria-label={t('agent.truncateFromHere')}
        onClick={() => onTruncateFrom(message.id)}
      >
        {t('agent.meta.truncate')}
      </Button>
    ) : null;
  const requestedModelName = message.generatedBy
    ? modelDisplayName(modelConfigForBadge, message.generatedBy)
    : '';
  const requestedModelLabel =
    message.generatedBy && requestedModelName !== message.generatedBy.modelId
      ? `${requestedModelName} (${message.generatedBy.modelId})`
      : requestedModelName;
  // 子4 W6：桥车道派生（徽标用；childTag 消息在下方各消费点排除）。
  const bridgeLaneActive = useAgyBridgeLaneActive();

  // Strip a child-execution tag (e.g. `[skill:story:d1] ...`) off assistant
  // content so it renders as an indented, labelled step instead of leaking the
  // raw tag into prose. The slice keeps injecting the tag; we only parse it here.
  const childTag = message.role === 'assistant' ? parseChildTag(message.content ?? '') : null;
  const rawAssistantContent = childTag ? childTag.rest : (message.content ?? '');
  const { cleanText: assistantContent, proposals: deepInquiryProposals } = useMemo(() => {
    if (message.role !== 'assistant') {
      return { cleanText: rawAssistantContent, proposals: [] };
    }
    const extracted = extractDeepInquiryProposals(rawAssistantContent);
    return {
      cleanText: sanitizeAgentDisplayContent(extracted.cleanText),
      proposals: extracted.proposals,
    };
  }, [message.role, rawAssistantContent]);

  // Render structured chain-directive JSON from child agents as a collapsible directive card.
  const chainDirective = childTag ? parseChainDirectiveJson(assistantContent) : null;

  // Typewriter: latch eligibility once at mount so non-streaming replies animate cleanly
  // to completion without an arbitrary 500ms mid-flight hard cutoff, while settled history
  // messages and previously mounted older messages never replay.
  const isStreaming = message.role === 'assistant' && message.streaming === true;
  const everStreamedRef = useRef(isStreaming);
  if (isStreaming) everStreamedRef.current = true;
  const initialTypewriterEligibleRef = useRef<boolean | null>(null);
  if (initialTypewriterEligibleRef.current === null) {
    initialTypewriterEligibleRef.current =
      !everStreamedRef.current &&
      !isStreaming &&
      message.kind !== 'aborted_partial' &&
      message.settledHistory !== true &&
      Boolean(isLatest) &&
      message.role === 'assistant';
  }
  const shouldAnimate =
    Boolean(initialTypewriterEligibleRef.current) &&
    !everStreamedRef.current &&
    !isStreaming &&
    message.kind !== 'aborted_partial' &&
    message.settledHistory !== true &&
    Boolean(isLatest) &&
    message.role === 'assistant' &&
    streamCursorBlink;
  const { displayedText, isAnimating, skip } = useTypewriter(assistantContent, 15, {
    enabled: shouldAnimate,
  });
  const textToRender = shouldAnimate ? displayedText : assistantContent;

  const snapshotActive = isStreaming || isAnimating;

  const renderedHtml = useMemo(() => {
    if (message.role === 'assistant' && !snapshotActive && assistantContent) {
      return renderAgentMessageMarkdown(assistantContent);
    }
    return null;
  }, [message.role, snapshotActive, assistantContent]);

  const revealRef = useRef(false);
  const [, setRevealVersion] = useState(0);
  const displayLen = useSmoothReveal(textToRender, {
    active: snapshotActive,
    revealed: revealRef.current,
  });
  const visibleText = snapshotActive ? textToRender.slice(0, displayLen) : assistantContent;
  const mdContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!snapshotActive) {
      revealRef.current = false;
    }
  }, [snapshotActive]);

  const streamRevealTick = useAppStore((s) => s.streamRevealTick);
  const lastRevealTickRef = useRef(streamRevealTick);
  useEffect(() => {
    if (streamRevealTick === lastRevealTickRef.current) return;
    lastRevealTickRef.current = streamRevealTick;
    if (!isStreaming) return;
    revealRef.current = true;
    setRevealVersion((v) => v + 1);
  }, [streamRevealTick, isStreaming]);

  const activeStreamChunks = useStreamChunks(visibleText, 0, {
    effect: streamTextEffect ?? 'glow',
    active: snapshotActive,
    revealed: revealRef.current,
  });

  const streamingSplit = useMemo(() => {
    if (message.role !== 'assistant' || !snapshotActive || !visibleText) {
      return null;
    }
    return splitStreamingMarkdownBlocks(visibleText);
  }, [message.role, snapshotActive, visibleText]);

  const undoSessionId = originSessionId || agentSessionId;
  const undoTurnId = message.turnRequestId ?? message.nativeEntryId ?? message.id;
  const canProbeTurnUndo =
    message.role === 'assistant' &&
    !isStreaming &&
    !childTag &&
    Boolean(currentProjectPath && undoSessionId && undoTurnId) &&
    hasSafeRenameAndUndoBridge();
  const [turnUndoEntries, setTurnUndoEntries] = useState<readonly TurnWriteEntryDto[]>([]);

  useEffect(() => {
    setTurnUndoEntries([]);
    if (!canProbeTurnUndo) return;
    let active = true;
    void listTurnWriteJournals({
      projectPath: currentProjectPath,
      sessionId: undoSessionId,
      turnId: undoTurnId,
    })
      .then((res) => {
        if (active) setTurnUndoEntries(res.entries);
      })
      .catch(() => {
        if (active) setTurnUndoEntries([]);
      });
    return () => {
      active = false;
    };
  }, [canProbeTurnUndo, currentProjectPath, undoSessionId, undoTurnId]);

  const handleMarkdownLinkClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor || !event.currentTarget.contains(anchor)) return;
      const rawHref = anchor.getAttribute('href');
      event.preventDefault();
      event.stopPropagation();

      const parsed = parseSafeAgentMarkdownHref(rawHref);
      if (!parsed) return;

      if (parsed.type === 'external-https') {
        openExternalLink(parsed.url);
        return;
      }

      if (parsed.type === 'closure-inquiry') {
        useDeepInquiryStore.getState().diRequestOpenWorkbench({
          mode: 'inquiry',
          runId: parsed.runId,
          ...(parsed.tab ? { tab: parsed.tab } : {}),
          ...(parsed.cardId ? { cardId: parsed.cardId } : {}),
        });
        return;
      }

      if (parsed.type === 'closure-doc') {
        const originProjectPath = useAppStore.getState().currentProject?.path ?? null;
        if (!originProjectPath) {
          useToastStore.getState().showToast(t('agent.linkDocUnavailable'), 'warning');
          return;
        }
        const normalizedRoot = normalizePath(originProjectPath).replace(/\/+$/, '');
        const absPath = `${normalizedRoot}/${parsed.relativePath}`;
        const anchorTitle = (anchor.textContent ?? '').trim();
        const fallbackName = parsed.relativePath.split('/').pop() ?? parsed.relativePath;
        const title =
          anchorTitle.length > 0 && anchorTitle.length <= 64 ? anchorTitle : fallbackName;

        void (async () => {
          try {
            const content = await readFile(absPath);
            const liveProjectPath = useAppStore.getState().currentProject?.path ?? null;
            if (!sameProjectPath(liveProjectPath, originProjectPath)) return;
            if (content === null) {
              useToastStore.getState().showToast(t('agent.linkDocUnavailable'), 'warning');
              return;
            }
            useAppStore.getState().openFile(absPath, title, content, { activate: true });
          } catch {
            const liveProjectPath = useAppStore.getState().currentProject?.path ?? null;
            if (sameProjectPath(liveProjectPath, originProjectPath)) {
              useToastStore.getState().showToast(t('agent.linkDocUnavailable'), 'warning');
            }
          }
        })();
      }
    },
    [t],
  );

  const messageTime = formatMessageTime(message.createdAt, resolvedLocale);

  if (message.role === 'user') {
    const parsedPrefix = extractBakedUserAttachmentPrefix(message.content);
    const displayUserContent = parsedPrefix.stripped ? parsedPrefix.content : message.content;
    const displayReferences = parsedPrefix.stripped
      ? mergeUserMessageReferences(parsedPrefix.references, message.references)
      : (message.references ?? []);

    const userInfo: ReactNode[] = [];
    if (messageTime) {
      userInfo.push(
        <time key="time" className="agent-msg-time" dateTime={messageTime.iso}>
          {messageTime.label}
        </time>,
      );
    }
    const userActions: ReactNode[] = [];
    if (forkButton) userActions.push(forkButton);
    if (displayUserContent) {
      userActions.push(
        <CopyIconButton
          key="copy"
          className="agent-msg-meta-btn agent-msg-copy"
          label={t('agent.meta.copy')}
          copiedLabel={t('agent.meta.copied')}
          iconOnly={false}
          tooltip={false}
          iconSize={12}
          onCopy={() => copyMessageText(displayUserContent, t)}
        />,
      );
    }
    if (truncateButton) userActions.push(truncateButton);

    return (
      <div
        className={`agent-msg agent-msg-user${enter ? ' closure-agent-msg-enter' : ''}`}
        data-turn-msg-id={message.id}
      >
        <div className="agent-msg-label">{t('agent.you')}</div>
        <div className="agent-msg-content">{displayUserContent}</div>
        {displayReferences.length > 0 && (
          <div className="agent-msg-references">
            {displayReferences.map((ref) =>
              ref.type === 'selection' ? (
                <SelectionReferenceChip key={`selection-${ref.id}`} ref={ref} />
              ) : ref.type === 'image' ? (
                <ImageReferenceThumb
                  key={`image-${ref.id}`}
                  image={ref}
                  dataUrl={(ref as ImageAttachment & { dataUrl?: string }).dataUrl}
                  t={t}
                />
              ) : (
                <span
                  key={`${ref.type}-${ref.id}`}
                  className={`agent-attachment-chip${ref.type === 'session' ? ' agent-attachment-chip-session' : ''}`}
                  data-attachment-type={ref.type}
                  title={ref.label}
                >
                  <AgentFluentIcon
                    name={attachmentIcon(ref.type)}
                    className="agent-attachment-ref-icon"
                  />
                  {ref.label}
                </span>
              ),
            )}
          </div>
        )}
        <MessageMetaLine info={userInfo} actions={userActions} className="agent-msg-meta--user" />
      </div>
    );
  }

  if (message.role === 'tool') {
    const results = message.toolResults ?? [];
    const findingsResults: typeof results = [];
    const draftResults: typeof results = [];
    const cardBoardViews: NonNullable<ReturnType<typeof extractCardBoardView>>[] = [];
    const safeDeleteProposals: NonNullable<ReturnType<typeof extractSafeDeleteProposal>>[] = [];
    const stepResults: typeof results = [];
    for (const r of results) {
      if (
        (r.toolName ?? r.toolId ?? '') === 'present_result' &&
        (r.metadata as { ok?: unknown } | undefined)?.ok !== false
      )
        continue;
      const boardView = extractCardBoardView(r);
      if (boardView) cardBoardViews.push(boardView);
      else if (dispatchDraftBadgeKey(r) !== null) draftResults.push(r);
      else if ((extractReaderAuditFindings(r.metadata)?.items.length ?? 0) > 0)
        findingsResults.push(r);
      else {
        const delProp = extractSafeDeleteProposal(r);
        if (delProp) safeDeleteProposals.push(delProp);
        else stepResults.push(r);
      }
    }
    const childTagOnTool = parseChildTag(message.content ?? '');
    const bridgeOnTool = bridgeLaneActive && !childTagOnTool;
    const manuscriptContext = (callId: string | undefined) =>
      originSessionId && message.nativeEntryId && callId && !childTagOnTool
        ? { sessionId: originSessionId, entryId: message.nativeEntryId, callId }
        : undefined;

    return (
      <div className="agent-msg agent-msg-tool">
        {cardBoardViews.map((board, i) => (
          <InlineCardOwnerBoard key={`board-${board.runId}-${i}`} board={board} />
        ))}
        {safeDeleteProposals.map((p, i) => (
          <SafeDeleteProposalCard key={`delprop-${p.proposalId}-${i}`} proposal={p} />
        ))}
        {draftResults.map((r, i) => (
          <DispatchDraftCard key={`draft-${i}`} result={r} />
        ))}
        {findingsResults.map((r, i) => (
          <ReviewFindingsCard
            key={`findings-${i}`}
            result={r}
            messageId={message.id}
            manuscriptContext={manuscriptContext(r.toolCallId)}
          />
        ))}
        {stepResults.length > 0 &&
          (stepResults.length > 1 ? (
            <Collapsible
              defaultOpen
              className="agent-work-steps"
              headerClassName="agent-work-steps-header"
              bodyClassName="agent-work-steps-body"
              chevron="start"
              chevronIcons={{ open: 'expand_more', closed: 'chevron_right' }}
              header={
                <>
                  <span className="agent-work-steps-title">{t('agent.workSteps')}</span>
                  <span className="agent-work-steps-count">
                    {t('agent.workStepsCount', { count: stepResults.length })}
                  </span>
                </>
              }
            >
              {stepResults.map((r, i) => (
                <AgentToolCard
                  key={`step-${i}`}
                  result={r}
                  bridge={bridgeOnTool}
                  manuscriptContext={manuscriptContext(r.toolCallId)}
                />
              ))}
            </Collapsible>
          ) : (
            <div className="agent-work-steps">
              {stepResults.map((r, i) => (
                <AgentToolCard
                  key={`step-${i}`}
                  result={r}
                  bridge={bridgeOnTool}
                  manuscriptContext={manuscriptContext(r.toolCallId)}
                />
              ))}
            </div>
          ))}
        {turnNarrativeRead && <NarrativeTurnReadSummaryView summary={turnNarrativeRead} />}
        {forkButton && <div className="agent-msg-footer-actions">{forkButton}</div>}
      </div>
    );
  }

  const recallEntryId = onOpenRecall ? recallNativeEntryId(message) : undefined;
  const recallButton =
    onOpenRecall && recallEntryId ? (
      <Button
        appearance="transparent"
        size="small"
        key="recall"
        type="button"
        className="agent-msg-meta-btn workbench-recall-entry"
        onClick={() => onOpenRecall(recallEntryId)}
      >
        {t('workbench.recall.title')}
      </Button>
    ) : null;

  const assistantInfo: ReactNode[] = [];
  if (message.role === 'assistant' && message.generatedBy) {
    assistantInfo.push(
      <span key="model" className="agent-msg-generated-by">
        {t('agent.messageGeneratedBy', { model: requestedModelLabel })}
        {message.generatedBy.reportedModelIds?.length ? (
          <span
            className="agent-msg-generated-by-from"
            title={t('agent.messageProviderReportedHint')}
          >
            {' · '}
            {t('agent.messageProviderReportedModel', {
              models: message.generatedBy.reportedModelIds.join(', '),
            })}
          </span>
        ) : null}
        {message.generatedBy.fallbackFrom?.length ? (
          <span className="agent-msg-generated-by-from">
            {' · '}
            {t('agent.messageGeneratedByFallback', {
              from: message.generatedBy.fallbackFrom
                .map((failed) => modelDisplayName(modelConfigForBadge, failed))
                .join(['zh-CN', 'zh-TW', 'ja-JP'].includes(resolvedLocale) ? '、' : ', '), // i18n-guard-allow: CJK ideographic comma separator (zh-CN/zh-TW/ja-JP)
            })}
          </span>
        ) : null}
      </span>,
    );
  }
  if (messageTime) {
    assistantInfo.push(
      <time key="time" className="agent-msg-time" dateTime={messageTime.iso}>
        {messageTime.label}
      </time>,
    );
  }

  const assistantActions: ReactNode[] = [];
  if (recallButton) assistantActions.push(recallButton);
  if (forkButton) assistantActions.push(forkButton);
  if (!isStreaming && assistantContent && !chainDirective) {
    assistantActions.push(
      <CopyIconButton
        key="copy"
        className="agent-msg-meta-btn agent-msg-copy"
        label={t('agent.meta.copy')}
        copiedLabel={t('agent.meta.copied')}
        iconOnly={false}
        tooltip={false}
        iconSize={12}
        onCopy={() => copyMessageText(assistantContent, t)}
      />,
    );
  }
  if (truncateButton) assistantActions.push(truncateButton);
  if (!isStreaming && !childTag && turnUndoEntries.length > 0) {
    assistantActions.push(
      <AgentMessageUndoSlot
        key="turn-reverse-undo"
        sessionId={undoSessionId}
        turnId={undoTurnId}
        disabled={isStreaming || Boolean(childTag)}
        initialEntries={turnUndoEntries}
        onUndone={(result) => {
          if (result.status === 'all_restored') setTurnUndoEntries([]);
        }}
      />,
    );
  }

  const hasCouncilToolCall = Boolean(
    message.toolCalls?.some(
      (tc) =>
        tc.name === 'workbench_plan_discussion' ||
        tc.name === 'dispatch_council_member' ||
        tc.name === 'workbench_read_discussion' ||
        tc.name === 'workbench_update_draft',
    ),
  );
  const isCouncilHost =
    !childTag &&
    (agentCreationMode || hasCouncilToolCall) &&
    Boolean(assistantContent || hasCouncilToolCall);
  const effectiveOpinionReceipt = opinionReceipt ?? extractMessageOpinionReceipt(message);

  return (
    <div
      className={`agent-msg agent-msg-assistant${childTag ? ' agent-msg-assistant--child' : ''}${enter ? ' closure-agent-msg-enter' : ''}`}
    >
      <div
        className={`agent-msg-label${childTag ? ' agent-msg-label--child' : isCouncilHost ? ' agent-msg-label--council-host' : ''}`}
        title={childTag ? undefined : t('agent.leader')}
      >
        {childTag ? (
          <>
            {childTag.source === 'skill' ? t('agent.childSkill') : t('agent.subAgent')}
            {' · '}
            {roleLabel(childTag.role, t)}
            {childTag.depth > 1 ? ` · d${childTag.depth}` : ''}
          </>
        ) : isCouncilHost ? (
          <>
            <span className="agent-council-host-name">{leaderDisplayName}</span>
            <span className="agent-council-host-badge">
              <FluentIcon name="sparkle" />
              {t('agent.councilHostBadge')}
            </span>
            {requestedModelLabel ? (
              <span className="agent-council-host-model">
                <FluentIcon name="bot" />
                {requestedModelLabel}
              </span>
            ) : null}
          </>
        ) : (
          leaderDisplayName
        )}
      </div>
      {message.nativeOutcome && !suppressNativeOutcome && (
        <AlertBanner
          intent={message.nativeOutcome.status === 'failed' ? 'error' : 'warning'}
          compact
          title={t(
            message.nativeOutcome.status === 'failed'
              ? 'agent.nativeResponseFailed'
              : message.nativeOutcome.status === 'aborted'
                ? 'agent.nativeResponseAborted'
                : 'agent.nativeResponseUnavailable',
          )}
          className="agent-message-native-outcome"
        >
          {message.nativeOutcome.status !== 'unavailable'
            ? renderNativeOutcomeErrorMessage(message.nativeOutcome.errorMessage, t)
            : null}
        </AlertBanner>
      )}
      {!proseOnly && message.reasoning ? (
        <ReasoningFold
          reasoning={message.reasoning}
          streaming={isStreaming}
          defaultOpen={false}
          revealed={revealRef.current}
          effect={streamTextEffect ?? 'glow'}
          t={t}
        />
      ) : null}
      {chainDirective ? (
        <ChainDirectiveCard payload={chainDirective} />
      ) : !snapshotActive && renderedHtml ? (
        <div
          className="agent-msg-content agent-msg-md agent-msg-md--chat"
          onClick={handleMarkdownLinkClick}
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      ) : snapshotActive &&
        streamingSplit &&
        (streamingSplit.settledBlocks.length > 0 || streamingSplit.activeBlock) ? (
        <div
          ref={mdContainerRef}
          className="agent-msg-content agent-msg-md agent-msg-md--chat agent-msg-md--streaming"
          data-gliding-caret="true"
          data-effect={activeStreamChunks.effect}
          onClick={handleMarkdownLinkClick}
        >
          {streamingSplit.settledBlocks.map((block, idx) => (
            <SettledMarkdownBlock key={idx} content={block} />
          ))}
          {streamingSplit.activeBlock && (
            <ActiveStreamingBlock
              activeBlock={streamingSplit.activeBlock}
              effect={activeStreamChunks.effect}
              includeCaretAnchor={snapshotActive && streamCursorBlink}
              freshTimings={activeStreamChunks.freshTimings ?? []}
            />
          )}
          <GlidingStreamCaret
            containerRef={mdContainerRef}
            active={snapshotActive}
            disabled={!streamCursorBlink}
            effect={activeStreamChunks.effect === 'glow-soft' ? 'glow' : activeStreamChunks.effect}
            measureKey={visibleText.length}
          />
        </div>
      ) : null}
      {!proseOnly && isStreaming && message.stalled && (
        <InlineNotice intent="warning" compact className="agent-stream-stalled">
          {t('agent.streamStalled')}
        </InlineNotice>
      )}
      {shouldAnimate && isAnimating && !chainDirective && (
        <Button
          type="button"
          appearance="subtle"
          size="small"
          shape="circular"
          className="agent-typewriter-skip"
          icon={<FluentIcon name="lastPage" />}
          onClick={skip}
        >
          {t('agent.skipAnimation')}
        </Button>
      )}
      {!isStreaming && turnNarrativeRead && (
        <NarrativeTurnReadSummaryView
          summary={turnNarrativeRead}
          recallEntryId={recallNativeEntryId(message)}
          onOpenRecall={onOpenRecall}
        />
      )}
      {!isStreaming &&
        !childTag &&
        !suppressDeepInquiryProposal &&
        deepInquiryProposals.map((proposal) => (
          <DeepInquiryProposalCard
            key={proposal.proposalId}
            proposal={proposal}
            messageId={message.id}
          />
        ))}
      {!isStreaming && !childTag && effectiveOpinionReceipt && (
        <AuthorOpinionReceiptPill receipt={effectiveOpinionReceipt} />
      )}
      {!proseOnly && isStreaming && message.streamingToolName && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-tool-call-badge agent-tool-call-badge--live"
          role="status"
        >
          <StatusIndicator status="running" />
          {t('agent.toolCalling', { name: toolLabel(message.streamingToolName, t) })}
          {bridgeLaneActive && !childTag ? (
            <span className="agent-tool-call-bridge-chip" title={t('agent.bridgeToolBadgeTitle')}>
              {t('agent.bridgeToolBadge')}
            </span>
          ) : null}
        </InlineNotice>
      )}
      {!proseOnly &&
        message.toolCalls
          ?.filter((tc) => !resolvedToolCallIds?.has(tc.id))
          .map((tc) => {
            const { icon } = toolPresentation(tc.name);
            return (
              <div key={tc.id} className="agent-tool-call-badge">
                <AgentFluentIcon name={icon} />
                {toolLabel(tc.name, t)}
              </div>
            );
          })}
      <MessageMetaLine info={assistantInfo} actions={assistantActions} />
    </div>
  );
}

// Memoized: a streaming reply appends new messages frequently; without this
// every already-rendered message re-renders on each new event in the list.
export const AgentMessageItem = memo(AgentMessageItemImpl);
