/** Web fetch + render-state capture tool handlers (SSRF-guarded, never-throws). */
import path from 'node:path';
import TurndownService from 'turndown';
import { getAgentSession, type SessionPermissionMode } from '@closure/desktop-agent';
import {
  foldPathForDenyOrKey,
  type DocParserConfig,
  type SearchConfig,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { netFetch, readTextWithCap, ResearchNetworkError } from '@closure/media-research/research/netFetch';
import {
  assertPublicHttpUrl,
  SsrfBlockedError,
  urlOrigin,
} from '@closure/shell-core/research/netGuard';
import { xSourceIdentity as xIdentity, type XPost } from '@closure/media-research/research/searchBoostXPipeline';
import { runXSearch, type XSearchDeps } from '@closure/media-research/research/searchBoostXRunner';
import { redditPermalinkIdentity } from '@closure/media-research/research/searchBoostRedditModel';
import {
  runRedditRead,
  renderRedditReadMarkdown,
  redditPageReadBlockForUrl,
  refreshRedditReadEvidence,
  type RedditReadDeps,
} from '@closure/media-research/research/searchBoostRedditRunner';
import { readSearchConfig } from '@closure/media-research/research/searchConfig';
import { readDocParserConfig } from '@closure/media-research/research/docParserConfigV2';
import { setResearchSessionAllowlist } from '../../research/researchSession';
import { captureRenderedPage, type RenderCaptureOutcome } from '@closure/media-research/research/renderCapture';
import {
  buildUrlCacheKey,
  getResearchCacheEntry,
  upsertResearchCacheEntry,
} from '../../research/researchCachePool';
import {
  isWebContentBlockedForTrack,
  partitionCacheByTrack,
  resolveToolTrackAllowAdult,
} from '../dualTrackShellHelpers';
import {
  defaultSearchBoostPageCache,
  readSearchBoostPage,
  focusFilter,
  windowPageResult,
  SearchBoostPageError,
  type SearchBoostPageReadResult,
  type SearchBoostPageServiceDeps,
} from '@closure/media-research/research/searchBoostPageService';
import type { ToolHandler, ToolExecuteResponse } from './types';

// ── Constants ──

export const WEB_FETCH_DEFAULT_MAX_CHARS = 64_000;
export const WEB_FETCH_MAX_CHARS_LIMIT = 500_000;
export const RENDER_TEXT_CAP = 64_000;
export const WEB_FETCH_MAX_BYTES = 2 * 1024 * 1024;

// ── Param coercion (no zod in this package — mirror wikiHandlers) ──

export function coerceFetchParams(params: Record<string, unknown>): {
  url?: string;
  maxChars?: number;
  focus?: string;
  offset?: number;
  refresh?: boolean;
  xThread?: boolean;
  redditComments?: number;
} {
  const url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : undefined;
  let maxChars: number | undefined;
  if (typeof params.maxChars === 'number' && Number.isFinite(params.maxChars)) {
    maxChars = Math.min(Math.max(Math.round(params.maxChars), 1), WEB_FETCH_MAX_CHARS_LIMIT);
  }
  const focusRaw = typeof params.focus === 'string' ? params.focus.trim() : undefined;
  const focus = focusRaw ? focusRaw : undefined;
  let offset: number | undefined;
  if (typeof params.offset === 'number' && Number.isFinite(params.offset) && params.offset >= 0) {
    offset = Math.trunc(params.offset);
  }
  return {
    url,
    maxChars,
    focus,
    offset,
    ...(params.refresh === true ? { refresh: true } : {}),
    ...(params.xThread === true ? { xThread: true } : {}),
    ...(typeof params.redditComments === 'number' ? { redditComments: params.redditComments } : {}),
  };
}

export function coerceRenderParams(params: Record<string, unknown>): {
  url?: string;
  expandCollapsibles: boolean;
  includeText: boolean;
  offset?: number;
  focus?: string;
  maxChars?: number;
} {
  const url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : undefined;
  let offset: number | undefined;
  if (typeof params.offset === 'number' && Number.isFinite(params.offset) && params.offset >= 0) {
    offset = Math.trunc(params.offset);
  }
  const focusRaw = typeof params.focus === 'string' ? params.focus.trim() : '';
  const focus = focusRaw || undefined;
  let maxChars: number | undefined;
  if (typeof params.maxChars === 'number' && Number.isFinite(params.maxChars)) {
    maxChars = Math.min(Math.max(Math.round(params.maxChars), 1), WEB_FETCH_MAX_CHARS_LIMIT);
  }
  return {
    url,
    expandCollapsibles: params.expandCollapsibles === true,
    includeText: params.includeText !== false,
    ...(offset !== undefined ? { offset } : {}),
    ...(focus !== undefined ? { focus } : {}),
    ...(maxChars !== undefined ? { maxChars } : {}),
  };
}

export type FetchContentKind = 'html' | 'text' | 'pdf' | 'image' | 'other';

export function classifyContentType(contentType: string): FetchContentKind {
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  if (
    mime === 'text/plain' ||
    mime === 'text/markdown' ||
    mime === 'application/json' ||
    mime === 'text/json' ||
    mime === 'application/xml' ||
    mime === 'text/xml' ||
    mime === ''
  )
    return 'text';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  return 'other';
}

export const TURNDOWN_REMOVED_TAGS = [
  'script',
  'style',
  'nav',
  'noscript',
  'iframe',
  'svg',
  'template',
] as const;

export function htmlToMarkdown(html: string): string {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
  });
  for (const tag of TURNDOWN_REMOVED_TAGS) {
    // turndown matches tag names at runtime; its Filter TYPE only knows
    // HTMLElement tags ('svg' lives in SVGElementTagNameMap) — bridge the gap.
    service.remove(tag as Parameters<TurndownService['remove']>[0]);
  }
  return service.turndown(html).trim();
}

// ── Capping + provenance (exported for tests) ──

export function capFetchedText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}…\n\n[已截断，原文 ${text.length} 字符，仅保留前 ${maxChars}]`,
    truncated: true,
  };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ── SSRF allowlist (design D7) ──

/** Origin-level entries exempt from private-address check (SearXNG + docParser origins). */
export function researchFetchAllowlist(
  config?: SearchConfig,
  docParserConfig?: DocParserConfig,
): string[] {
  const cfg = config ?? readSearchConfig();
  const origins = new Set<string>();
  const legacySearxngUrls = (cfg as { searxngUrls?: readonly string[] } | undefined)?.searxngUrls;
  for (const entry of legacySearxngUrls ?? []) {
    try {
      origins.add(urlOrigin(new URL(entry)));
    } catch {
      // Malformed user config entry — skip.
    }
  }
  const docBaseUrl =
    docParserConfig === undefined ? readDocParserConfig().baseUrl : docParserConfig.baseUrl;
  if (docBaseUrl) {
    try {
      origins.add(urlOrigin(new URL(docBaseUrl)));
    } catch {
      // Malformed user config entry — skip.
    }
  }
  const list = [...origins];
  setResearchSessionAllowlist(list);
  return list;
}

/** Load the docParser config for the allowlist without ever throwing (never-throws, R8). */
function safeLoadDocParser(load: () => DocParserConfig): DocParserConfig {
  try {
    return load();
  } catch {
    return {};
  }
}

// ── Fetch seam ──

export interface FetchedPage {
  status: number;
  ok: boolean;
  /** Final URL after redirects (fetch follows by default). */
  finalUrl: string;
  contentType: string;
  body: string;
}

export type PageFetcher = (
  url: string,
  signal: AbortSignal,
  opts?: { allowlist?: readonly string[] },
) => Promise<FetchedPage>;

/** Default fetcher: netFetch with per-hop redirect guard and streaming body cap. */
export async function netFetchPage(
  url: string,
  signal: AbortSignal,
  opts: { allowlist?: readonly string[] } = {},
): Promise<FetchedPage> {
  const guard = opts.allowlist
    ? (next: string) => assertPublicHttpUrl(next, opts.allowlist!)
    : undefined;
  const res = await netFetch(url, { signal }, { guard, strictRedirect: true });
  const contentType = res.headers.get('content-type') ?? '';
  const body = await readTextWithCap(res, WEB_FETCH_MAX_BYTES, url);
  return { status: res.status, ok: res.ok, finalUrl: res.url || url, contentType, body };
}

// ── Friendly failure builders (never a throw, R8) ──

function ssrfBlockedOutput(url: string, err: unknown): ToolExecuteResponse {
  const message = err instanceof SsrfBlockedError ? err.message : `目标地址被安全策略拦截：${url}`;
  return {
    title: 'web_fetch',
    output: `${message}\n（安全策略：仅允许公网 http/https 地址；如需访问本地服务，请在「设置 → 联网研究」中把它配置为研究端点。）`,
    metadata: {
      url,
      blocked: true,
      blockReason: err instanceof SsrfBlockedError ? err.blockReason : undefined,
    },
  };
}

function fetchFailureOutput(url: string, err: unknown): ToolExecuteResponse {
  const message = err instanceof Error ? err.message : String(err);
  return {
    title: 'web_fetch',
    output: `抓取失败：${message}。请确认 URL 可达后重试，或先用 web_search 找到可用来源。`,
    metadata: { url, error: message },
  };
}

function buildFetchSuccess(args: {
  requestedUrl: string;
  finalUrl: string;
  kind: FetchContentKind;
  contentType: string;
  content: string;
  maxChars: number;
  note?: string;
}): ToolExecuteResponse {
  const { text, truncated } = capFetchedText(args.content, args.maxChars);
  const redirected = args.finalUrl !== args.requestedUrl;
  const lines = [text, '', '---', `来源: ${args.finalUrl}`];
  if (redirected) lines.push(`重定向: ${args.requestedUrl} → ${args.finalUrl}`);
  if (args.note) lines.push(args.note);
  lines.push(`检索日期: ${today()}`);
  return {
    title: `web_fetch: ${args.requestedUrl.slice(0, 40)}`,
    output: lines.join('\n'),
    metadata: {
      url: args.requestedUrl,
      finalUrl: args.finalUrl,
      redirected,
      kind: args.kind,
      contentType: args.contentType,
      chars: text.length,
      truncated,
    },
  };
}

// ── web_fetch handler ──

export const WEB_FETCH_SPA_SHELL_CHAR_THRESHOLD = 80;

const JS_GATE_SHELL_RE =
  /enable\s+javascript|you\s+need\s+to\s+enable\s+javascript|javascript\s+is\s+required|please\s+turn\s+on\s+javascript|requires\s+javascript|请启用\s*javascript|需要开启\s*javascript|当前页面需要开启\s*javascript/i;

/** Heuristic check for SPA empty shells or explicit JS gates on static HTTP HTML reads. */
export function looksLikeSpaShell(args: {
  sourceTotalChars: number;
  content: string;
  rawBody?: string;
  focusMiss?: boolean;
}): boolean {
  if (args.focusMiss) return false;
  if (args.sourceTotalChars < WEB_FETCH_SPA_SHELL_CHAR_THRESHOLD) return true;
  if (
    args.sourceTotalChars < 400 &&
    JS_GATE_SHELL_RE.test(`${args.content}\n${args.rawBody ?? ''}`)
  ) {
    return true;
  }
  return false;
}

function buildRenderedFallbackPageResult(args: {
  requestedUrl: string;
  finalUrl: string;
  renderedText: string;
  focus?: string;
  offset?: number;
  maxChars: number;
  contentType?: string;
}): SearchBoostPageReadResult {
  const full = args.renderedText.trim();
  const focused = focusFilter(full, args.focus);
  const focusMiss = Boolean(args.focus && !focused);
  const filteredByFocus = Boolean(args.focus && focused !== full && !focusMiss);
  return windowPageResult(
    {
      requestedUrl: args.requestedUrl,
      finalUrl: args.finalUrl,
      via: 'render-fallback',
      kind: 'html',
      contentType: args.contentType ?? 'text/html',
      content: focused,
      sourceTotalChars: full.length,
      filteredByFocus,
      focusMiss,
      cacheHit: false,
      compatibilityRetry: false,
      fetchedAt: new Date().toISOString(),
      tookMs: 0,
    },
    args.offset ?? 0,
    args.maxChars,
  );
}

export interface WebFetchHandlerDeps {
  redditRead?: typeof runRedditRead;
  redditDeps?: RedditReadDeps;
  xSearch?: typeof runXSearch;
  xDeps?: XSearchDeps;
  fetchPage?: PageFetcher;
  loadConfig?: () => SearchConfig;
  /** WP6 seam: docParser endpoint host joins the SSRF allowlist. */
  loadDocParserConfig?: () => DocParserConfig;
  guard?: (url: string, allowlist: readonly string[]) => Promise<void>;
  /** Shared page-service seam (10-11 fetch child): overrides the whole read. */
  readPage?: typeof readSearchBoostPage;
  /** Page-service deps (cache/cookies/transport injection for tests). */
  pageDeps?: SearchBoostPageServiceDeps;
  /** Hidden BrowserWindow render fallback seam (default: captureRenderedPage). */
  capturePage?: typeof captureRenderedPage;
}

/** Format a successful page-service read as the web_fetch output (exported for tests). */
export function buildPageReadOutput(
  url: string,
  read: SearchBoostPageReadResult,
): ToolExecuteResponse {
  const lines: string[] = [read.content];
  if (read.windowNote) lines.push('', `（${read.windowNote}）`);
  if (read.outline && read.outline.length > 0 && read.truncated) {
    const tocLines: string[] = ['章节目录（可用 focus="关键词" 或直接传 offset 跳读目标章节）：'];
    let tocChars = tocLines[0]!.length;
    for (const h of read.outline) {
      const indent = '  '.repeat(Math.max(0, h.level - 1));
      const row = `${indent}- [offset=${h.offset}] ${h.title}`;
      if (tocChars + row.length + 1 > 1_200) break;
      tocLines.push(row);
      tocChars += row.length + 1;
    }
    if (tocLines.length > 1) lines.push('', tocLines.join('\n'));
  }
  if (read.focusMiss) {
    lines.push(
      '',
      '注：未找到匹配 focus 的段落（focusMiss）——正文存在但无命中；清空 focus 重新调用可取全文。',
    );
  } else if (read.filteredByFocus) {
    lines.push(
      '',
      `注：focus 已筛选正文——仅返回匹配段落及相邻段（选中 ${read.totalChars} / 原文 ${read.sourceTotalChars} 字符，filteredByFocus）；需要全文请清空 focus 重新调用。`,
    );
  }
  if (read.limitation) lines.push('', `限制：${read.limitation.message}`);
  if (read.via === 'reader' || (read.via === 'cache' && read.readerEndpoint)) {
    // Reader disclosure survives cache hits (originalVia preserved in the record).
    lines.push(
      '',
      `备用读取：经 Jina Reader（${read.readerEndpoint ?? 'r.jina.ai'}）取得；来源声明${read.readerReportedSourceUrl ? `：${read.readerReportedSourceUrl}（第三方声明，未经本机逐跳验证）` : '未提供'}。`,
    );
  }
  if (read.via === 'render-fallback') {
    lines.push('', '动态渲染：静态 HTML 疑似动态空壳，已自动通过本机隐藏沙箱浏览器渲染提取正文。');
  }
  lines.push('', '---', `来源: ${read.finalUrl}`);
  if (read.finalUrl !== read.requestedUrl)
    lines.push(`重定向: ${read.requestedUrl} → ${read.finalUrl}`);
  if (read.compatibilityRetry)
    lines.push('传输：原站首次请求中断，已在同一研究会话内重试一次成功。');
  lines.push(`检索日期: ${read.fetchedAt ? read.fetchedAt.slice(0, 10) : today()}`);
  return {
    title: `web_fetch: ${url.slice(0, 40)}`,
    output: lines.join('\n'),
    metadata: {
      url: read.requestedUrl,
      finalUrl: read.finalUrl,
      redirected: read.finalUrl !== read.requestedUrl,
      kind: read.kind,
      contentType: read.contentType,
      via: read.via,
      chars: read.content.length,
      totalChars: read.totalChars,
      sourceTotalChars: read.sourceTotalChars,
      offset: read.offset,
      nextOffset: read.nextOffset,
      truncated: read.truncated,
      focusMiss: read.focusMiss,
      filteredByFocus: read.filteredByFocus,
      cacheHit: read.cacheHit,
      compatibilityRetry: read.compatibilityRetry,
      ...(read.readerEndpoint ? { readerEndpoint: read.readerEndpoint } : {}),
      ...(read.readerReportedSourceUrl !== undefined
        ? { readerReportedSourceUrl: read.readerReportedSourceUrl }
        : {}),
      ...(read.limitation ? { limitation: read.limitation } : {}),
    },
  };
}

function pageErrorOutput(url: string, err: SearchBoostPageError): ToolExecuteResponse {
  const title = `web_fetch: ${url.slice(0, 40)}`;
  if (err.kind === 'blocked') {
    return {
      title,
      output: `${err.message}\n（安全策略：仅允许公网 http/https 地址；如需访问本地服务，请在「设置 → 联网研究」中把它配置为研究端点。）`,
      metadata: { url, blocked: true },
    };
  }
  if (err.kind === 'abort') {
    // The service message already carries the 读取已取消 prefix — never double it.
    return { title, output: err.message, metadata: { url, cancelled: true } };
  }
  if (err.kind === 'oversize') {
    return {
      title,
      output: `${err.message}可改用 render_page 渲染捕获，或请用户把内容保存进项目后用 parse_document 解析。`,
      metadata: { url, error: 'body-too-large' },
    };
  }
  if (err.kind === 'unsupported') {
    return {
      title,
      output: `${err.message}PDF 请改用 parse_document；图片请改用 analyze_image；JS 渲染页请用 render_page。`,
      metadata: { url, error: 'unsupported-content' },
    };
  }
  if (err.kind === 'empty') {
    return {
      title,
      output: `${err.message}页面可达但无可提取正文（可能是纯 JS 渲染页）。可改用 render_page 渲染捕获。`,
      metadata: { url, error: 'empty-content' },
    };
  }
  // http messages already carry the 抓取失败 prefix from the service.
  const message = err.kind === 'http' ? err.message : `抓取失败：${err.message}。`;
  const advice =
    err.kind === 'http'
      ? '请确认地址正确后重试，或先用 web_search 找到可用来源。'
      : '请检查网络/代理设置后重试。';
  return { title, output: `${message}${advice}`, metadata: { url, error: err.kind } };
}

export function createWebFetchHandler(deps: WebFetchHandlerDeps = {}): ToolHandler {
  const fetchPage = deps.fetchPage ?? netFetchPage;
  const loadConfig = deps.loadConfig ?? readSearchConfig;
  const loadDocParserConfig = deps.loadDocParserConfig ?? readDocParserConfig;
  const guard = deps.guard ?? assertPublicHttpUrl;
  const useService = deps.readPage !== undefined || deps.fetchPage === undefined;
  const readPage = deps.readPage ?? readSearchBoostPage;
  const pageDeps = deps.pageDeps;
  const capturePage = deps.capturePage ?? captureRenderedPage;

  return async ({ params, projectDir, abort, readContext, sessionId }) => {
    const allowAdult = resolveToolTrackAllowAdult(projectDir, readContext, sessionId);
    const coerced = coerceFetchParams(params);
    if (!coerced.url) {
      return {
        title: 'web_fetch',
        output: '参数无效，请提供要抓取的 URL（url 字符串，http/https）。',
        metadata: { error: 'invalid-params' },
      };
    }
    const url = coerced.url;
    const maxChars = coerced.maxChars ?? WEB_FETCH_DEFAULT_MAX_CHARS;

    let config: SearchConfig;
    try {
      config = loadConfig();
    } catch {
      config = { jinaFallbackEnabled: false } as SearchConfig;
    }

    const ordinaryBlock = redditPageReadBlockForUrl(url);
    if (ordinaryBlock && config.redditArchiveEnabled !== true) {
      return {
        title: 'web_fetch: Reddit',
        output: ordinaryBlock,
        metadata: { url, via: 'unavailable', privacyBlocked: true },
      };
    }
    if (redditPermalinkIdentity(url) && config.redditArchiveEnabled === true) {
      try {
        const loaded = await (deps.redditRead ?? runRedditRead)(url, {
          ...deps.redditDeps,
          loadConfig,
          signal: abort,
          commentLimit: coerced.redditComments,
        });
        if ('error' in loaded)
          return {
            title: 'web_fetch: Reddit',
            output: loaded.error,
            metadata: { url, error: 'reddit-read' },
          };
        let current = config;
        try {
          current = loadConfig();
        } catch {
          current = {} as SearchConfig;
        }
        const read = refreshRedditReadEvidence(loaded, current);
        const full = renderRedditReadMarkdown(read).content;
        const focused = focusFilter(full, coerced.focus);
        const offset = Math.min(coerced.offset ?? 0, focused.length);
        const content = focused.slice(offset, offset + maxChars);
        const nextOffset =
          offset + content.length < focused.length ? offset + content.length : null;
        return {
          title: `web_fetch: ${url.slice(0, 40)}`,
          output: [
            content,
            ...(nextOffset !== null ? [`续读 offset=${nextOffset}`] : []),
            ...(coerced.focus && !focused ? ['未命中 focus，清空可读取完整样本。'] : []),
            `来源: ${read.url}`,
            `路线: ${read.via}（归档样本，非完整讨论） · 取得时间: ${read.fetchedAt}`,
            ...read.warnings,
          ].join('\n'),
          metadata: {
            url,
            finalUrl: read.url,
            kind: 'reddit-thread',
            via: read.via,
            fetchedAt: read.fetchedAt,
            cacheHit: read.cacheHit,
            coverage: read.coverage,
            warnings: read.warnings,
            cancelled: read.cancelled,
            stopReason: read.stopReason,
            timedOut: read.timedOut,
            unavailableReason: read.unavailableReason,
            offset,
            nextOffset,
            chars: content.length,
            totalChars: focused.length,
            sourceTotalChars: full.length,
            truncated: offset > 0 || nextOffset !== null,
            filteredByFocus: Boolean(coerced.focus && focused !== full),
            focusMiss: Boolean(coerced.focus && !focused),
          },
        };
      } catch {
        return {
          title: 'web_fetch: Reddit',
          output: 'Reddit 归档读取未能完成。',
          metadata: { url, error: 'reddit-read', cancelled: abort.aborted },
        };
      }
    }

    // Exact-host identity check (xIdentity) blocks lookalike domains.
    const xStatusId = xIdentity(url).id;
    if (xStatusId) {
      try {
        const outcome = await (deps.xSearch ?? runXSearch)(
          { type: 'thread', post_id: xStatusId, limit: coerced.xThread ? 10 : 1 },
          { ...deps.xDeps, loadConfig, signal: abort },
        );
        const posts = outcome.items.filter((i): i is XPost => !('recent_posts' in i) && 'url' in i);
        const lines: string[] = [];
        for (const post of posts) {
          lines.push(
            `**${post.author || (post.username ? `@${post.username}` : 'X 帖子')}**（${post.url}）`,
            post.text,
          );
          if (post.created_at) lines.push(`发布时间: ${post.created_at}`);
          const metrics: string[] = [];
          if (post.likes !== undefined) metrics.push(`赞 ${post.likes}`);
          if (post.reposts !== undefined) metrics.push(`转 ${post.reposts}`);
          if (post.replies !== undefined) metrics.push(`回 ${post.replies}`);
          if (post.views !== undefined) metrics.push(`阅 ${post.views}`);
          if (metrics.length) lines.push(`互动: ${metrics.join(' · ')}`);
          if (post.in_reply_to) lines.push(`回复对象: https://x.com/i/status/${post.in_reply_to}`);
          lines.push('');
        }
        const sourceBody = lines.join('\n');
        const focused = focusFilter(sourceBody, coerced.focus);
        const offset = Math.min(coerced.offset ?? 0, focused.length);
        const body = focused.slice(offset, offset + maxChars);
        const nextOffset = offset + body.length < focused.length ? offset + body.length : null;
        const truncated = offset > 0 || nextOffset !== null;
        const coverage = coerced.xThread
          ? outcome.via === 'anonymous'
            ? '注：匿名 thread 路线只能读取单个帖子，以上不是完整讨论串。'
            : '注：官方路线的 thread 覆盖由服务端决定，不保证包含全部回复。'
          : outcome.via === 'anonymous'
            ? '注：单帖读取（oEmbed 匿名路线）——互动数据未知（不会补 0）。'
            : '';
        const output = [
          body,
          ...(truncated ? [`（已截断至 ${maxChars} 字符）`] : []),
          ...(nextOffset !== null ? [`续读 offset=${nextOffset}`] : []),
          ...(coerced.focus && !focused
            ? ['注：未找到匹配 focus 的段落，清空 focus 可读取正文。']
            : []),
          ...(coverage ? ['', coverage] : []),
          ...outcome.warnings.map((w) => `注：${w}`),
          ...(outcome.note ? [`注：${outcome.note}`] : []),
          '',
          '---',
          `来源: ${url}`,
          `路线: ${outcome.via}${outcome.officialRoute ? `（官方 ${outcome.officialRoute}）` : ''} · 凭据: ${outcome.credential}`,
          `检索日期: ${outcome.retrievedAt.slice(0, 10)}`,
        ].join('\n');
        return {
          title: `web_fetch: ${url.slice(0, 40)}`,
          output,
          metadata: {
            url,
            kind: 'x-post',
            via: outcome.via,
            credential: outcome.credential,
            posts: posts.length,
            retrievedAt: outcome.retrievedAt,
            truncated,
            warnings: outcome.warnings,
            partial: outcome.partial,
            thread: coerced.xThread === true,
            offset,
            nextOffset,
            totalChars: focused.length,
            sourceTotalChars: sourceBody.length,
            filteredByFocus: Boolean(coerced.focus && focused !== sourceBody),
            focusMiss: Boolean(coerced.focus && !focused),
            usage: outcome.usage,
            coverage: outcome.coverage,
            cancelled: outcome.cancelled,
          },
        };
      } catch {
        getLogger().warn({ error: 'x-read-failed' }, 'web_fetch: X status read failed');
        return {
          title: `web_fetch: ${url.slice(0, 40)}`,
          output: 'X 帖子读取失败。可稍后重试，或用 web_search（source=x）检索相关讨论。',
          metadata: { url, error: 'x-read-failed' },
        };
      }
    }

    let allowlist: string[] = [];
    try {
      allowlist = researchFetchAllowlist(config, safeLoadDocParser(loadDocParserConfig));
    } catch {
      // Config read failure → empty allowlist (guard stays fail-closed).
    }

    if (useService) {
      const renderGuard = pageDeps?.guard ?? guard;
      const cacheKey = `${allowAdult ? 'adult' : 'public'}:${buildUrlCacheKey(url)}`;
      const scopedPageCache = partitionCacheByTrack(
        pageDeps?.cache ?? defaultSearchBoostPageCache,
        allowAdult,
      );
      if (!coerced.refresh && projectDir?.trim()) {
        const cached = getResearchCacheEntry({
          projectPath: projectDir,
          cacheKey,
          ...(readContext !== undefined ? { readContext } : {}),
        });
        if (cached && cached.contentMarkdown.trim().length > 0) {
          try {
            await renderGuard(url, allowlist);
          } catch (err) {
            return ssrfBlockedOutput(url, err);
          }
          const full = cached.contentMarkdown;
          if (
            isWebContentBlockedForTrack({
              allowAdult,
              url: cached.finalUrl || url,
              title: cached.title,
              text: full,
            })
          ) {
            return {
              title: `web_fetch: ${url.slice(0, 40)}`,
              output: '当前全龄/公开轨道已拦截含受限成人内容的网页缓存。',
              metadata: { url, dualTrackBlocked: true },
            };
          }
          const focused = focusFilter(full, coerced.focus);
          const focusMiss = Boolean(coerced.focus && !focused);
          const filteredByFocus = Boolean(coerced.focus && focused !== full && !focusMiss);
          const cachedRead = windowPageResult(
            {
              requestedUrl: url,
              finalUrl: cached.finalUrl || cached.url,
              via: 'cache',
              kind: 'html',
              contentType: 'text/markdown',
              content: focused,
              sourceTotalChars: full.length,
              filteredByFocus,
              focusMiss,
              cacheHit: true,
              compatibilityRetry: false,
              fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
              tookMs: 0,
            },
            coerced.offset ?? 0,
            maxChars,
          );
          const fetchedDate = new Date(cached.fetchedAtMs).toISOString().slice(0, 10);
          const out = buildPageReadOutput(url, cachedRead);
          return {
            ...out,
            output: `${out.output}\n备注: 来自本项目考据缓存池（抓取于 ${fetchedDate}）；传 refresh: true 可联网强刷`,
            metadata: {
              ...out.metadata,
              cacheKey,
              cacheHit: true,
              projectCacheHit: true,
            },
          };
        }
      }

      const persistFullBodyToPool = (
        fullMarkdown: string,
        finalUrl: string,
        rawHtml?: string,
      ): void => {
        if (!projectDir?.trim() || !fullMarkdown.trim()) return;
        const titleMatch = rawHtml ? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml) : null;
        const headingMatch = /^#\s+(.+)$/m.exec(fullMarkdown);
        const derivedTitle = (
          titleMatch?.[1]?.replace(/\s+/g, ' ').trim() ||
          headingMatch?.[1]?.trim() ||
          finalUrl ||
          url
        ).slice(0, 200);
        upsertResearchCacheEntry({
          projectPath: projectDir,
          cacheKey,
          sourceKind: 'web',
          url,
          finalUrl: finalUrl || url,
          title: derivedTitle,
          contentMarkdown: fullMarkdown,
          ...(readContext !== undefined ? { readContext } : {}),
        });
      };

      try {
        // On production reads (no injected readPage spy), fetch full un-windowed body so the
        // project cache pool always persists the complete cleaned Markdown, then window locally.
        const isInjectedReadPage = deps.readPage !== undefined;
        let read: SearchBoostPageReadResult;
        let fullCleanedMarkdownForPool: string | undefined;

        if (isInjectedReadPage) {
          read = await readPage(
            url,
            {
              focus: coerced.focus,
              offset: coerced.offset,
              windowChars: maxChars,
              jinaFallbackEnabled: config.jinaFallbackEnabled === true,
              signal: abort,
              allowlist,
              ...(projectDir ? { projectDir } : {}),
            },
            {
              ...(pageDeps ?? {}),
              guard,
              allowlist,
              cache: scopedPageCache,
            },
          );
          if (!read.focusMiss && !read.filteredByFocus && !read.truncated) {
            fullCleanedMarkdownForPool = read.content;
          }
        } else {
          const fullRead = await readPage(
            url,
            {
              windowChars: Infinity,
              jinaFallbackEnabled: config.jinaFallbackEnabled === true,
              signal: abort,
              allowlist,
              ...(projectDir ? { projectDir } : {}),
            },
            {
              ...(pageDeps ?? {}),
              guard,
              allowlist,
              cache: scopedPageCache,
            },
          );
          fullCleanedMarkdownForPool = fullRead.content;
          const focused = focusFilter(fullRead.content, coerced.focus);
          const focusMiss = Boolean(
            coerced.focus && !focused && fullRead.content.trim().length > 0,
          );
          const filteredByFocus = Boolean(
            coerced.focus && !focusMiss && focused.length < fullRead.content.length,
          );
          read = windowPageResult(
            {
              ...fullRead,
              content: focused,
              sourceTotalChars: fullRead.content.length,
              filteredByFocus,
              focusMiss,
            },
            coerced.offset ?? 0,
            maxChars,
          );
        }

        const block = redditPageReadBlockForUrl(url) ?? redditPageReadBlockForUrl(read.finalUrl);
        if (block)
          return {
            title: 'web_fetch: Reddit',
            output: block,
            metadata: { url, via: 'unavailable', privacyBlocked: true },
          };

        if (
          read.kind === 'html' &&
          read.via !== 'reader' &&
          !abort.aborted &&
          looksLikeSpaShell({
            sourceTotalChars: read.sourceTotalChars,
            content: read.content,
            rawBody: read.rawBody,
            focusMiss: read.focusMiss,
          })
        ) {
          const rendered = await capturePage(
            read.finalUrl || url,
            {
              projectDir,
              includeText: true,
              captureImages: false,
              allowDiskWrite: false,
              signal: abort,
              allowlist,
            },
            { guard: renderGuard },
          );
          if (!rendered.ok && rendered.blocked) {
            return ssrfBlockedOutput(
              read.finalUrl || url,
              new SsrfBlockedError(
                read.finalUrl || url,
                rendered.blockReason ?? 'private-ip',
                rendered.error,
              ),
            );
          }
          if (!rendered.ok && rendered.captchaRequired) {
            return {
              title: `web_fetch: ${url.slice(0, 40)}`,
              output: rendered.error,
              metadata: {
                url,
                finalUrl: read.finalUrl || url,
                error: 'captcha-required',
                captchaRequired: true,
                ...(rendered.captchaKind ? { captchaKind: rendered.captchaKind } : {}),
              },
            };
          }
          if (rendered.ok && rendered.text.trim().length > read.sourceTotalChars) {
            fullCleanedMarkdownForPool = rendered.text.trim();
            read = buildRenderedFallbackPageResult({
              requestedUrl: url,
              finalUrl: read.finalUrl || url,
              renderedText: rendered.text,
              focus: coerced.focus,
              offset: coerced.offset,
              maxChars,
              contentType: read.contentType,
            });
          }
        }

        if (
          isWebContentBlockedForTrack({
            allowAdult,
            url: read.finalUrl || url,
            text: fullCleanedMarkdownForPool ?? read.content,
          })
        ) {
          return {
            title: `web_fetch: ${url.slice(0, 40)}`,
            output: '当前全龄/公开轨道已拦截含受限成人内容的抓取结果。',
            metadata: { url, finalUrl: read.finalUrl || url, dualTrackBlocked: true },
          };
        }
        if (fullCleanedMarkdownForPool && (read.kind === 'html' || read.kind === 'text')) {
          persistFullBodyToPool(fullCleanedMarkdownForPool, read.finalUrl || url, read.rawBody);
        }

        const result = buildPageReadOutput(url, read);
        if (redditPermalinkIdentity(url))
          return {
            ...result,
            output: `${result.output}\nReddit 归档未启用；当前结果来自普通网页读取。`,
            metadata: { ...result.metadata, redditArchive: 'disabled' },
          };
        return result;
      } catch (err) {
        const isAntiBotHttpStatus =
          err instanceof SearchBoostPageError &&
          err.kind === 'http' &&
          (err.httpStatus === 403 ||
            err.httpStatus === 503 ||
            /\bHTTP (?:403|503)\b/.test(err.message));
        if (
          err instanceof SearchBoostPageError &&
          (err.kind === 'empty' || isAntiBotHttpStatus) &&
          !abort.aborted &&
          !redditPageReadBlockForUrl(url)
        ) {
          const rendered = await capturePage(
            url,
            {
              projectDir,
              includeText: true,
              captureImages: false,
              allowDiskWrite: false,
              signal: abort,
              allowlist,
            },
            { guard: renderGuard },
          );
          if (!rendered.ok && rendered.blocked) {
            return ssrfBlockedOutput(
              url,
              new SsrfBlockedError(url, rendered.blockReason ?? 'private-ip', rendered.error),
            );
          }
          if (!rendered.ok && rendered.captchaRequired) {
            return {
              title: `web_fetch: ${url.slice(0, 40)}`,
              output: rendered.error,
              metadata: {
                url,
                error: 'captcha-required',
                captchaRequired: true,
                ...(rendered.captchaKind ? { captchaKind: rendered.captchaKind } : {}),
              },
            };
          }
          if (rendered.ok && rendered.text.trim().length > 0) {
            persistFullBodyToPool(rendered.text.trim(), url);
            const fallbackRead = buildRenderedFallbackPageResult({
              requestedUrl: url,
              finalUrl: url,
              renderedText: rendered.text,
              focus: coerced.focus,
              offset: coerced.offset,
              maxChars,
            });
            return buildPageReadOutput(url, fallbackRead);
          }
        }
        if (err instanceof SearchBoostPageError) return pageErrorOutput(url, err);
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err), url },
          'web_fetch: page read failed',
        );
        return fetchFailureOutput(url, err);
      }
    }

    // Legacy fixture pipeline (injected fetchPage seam only).
    // 1) Pre-flight SSRF guard (file:// + private/loopback blocked).
    try {
      await guard(url, allowlist);
    } catch (err) {
      return ssrfBlockedOutput(url, err);
    }

    let page: FetchedPage;
    try {
      page = await fetchPage(url, abort, { allowlist });
    } catch (err) {
      if (err instanceof ResearchNetworkError && err.reason === 'body-too-large') {
        return {
          title: `web_fetch: ${url.slice(0, 40)}`,
          output: `页面过大（原始响应超过 ${WEB_FETCH_MAX_BYTES} 字节下载上限），已中止抓取。可改用 render_page 渲染捕获，或请用户把内容保存进项目后用 parse_document 解析。`,
          metadata: { url, error: 'body-too-large' },
        };
      }
      return fetchFailureOutput(url, err);
    }

    if (!page.ok) {
      return {
        title: `web_fetch: ${url.slice(0, 40)}`,
        output: `抓取失败：HTTP ${page.status}（${url}）。请确认地址正确后重试，或先用 web_search 找到可用来源。`,
        metadata: {
          url,
          finalUrl: page.finalUrl,
          status: page.status,
          error: `HTTP ${page.status}`,
        },
      };
    }

    if (page.finalUrl && page.finalUrl !== url) {
      try {
        await guard(page.finalUrl, allowlist);
      } catch (err) {
        return ssrfBlockedOutput(page.finalUrl, err);
      }
    }

    const kind = classifyContentType(page.contentType);
    switch (kind) {
      case 'html':
        try {
          return buildFetchSuccess({
            requestedUrl: url,
            finalUrl: page.finalUrl,
            kind,
            contentType: page.contentType,
            content: htmlToMarkdown(page.body),
            maxChars,
          });
        } catch (err) {
          getLogger().warn(
            { err: err instanceof Error ? err.message : String(err), url },
            'web_fetch: turndown failed',
          );
          return fetchFailureOutput(url, err);
        }
      case 'text':
        return buildFetchSuccess({
          requestedUrl: url,
          finalUrl: page.finalUrl,
          kind,
          contentType: page.contentType,
          content: page.body,
          maxChars,
          note: page.contentType ? undefined : '备注: 响应未声明 Content-Type，已按纯文本返回。',
        });
      case 'pdf':
        return {
          title: `web_fetch: ${url.slice(0, 40)}`,
          output: `该 URL 返回 PDF 文档（${page.contentType}），web_fetch 不解析 PDF 二进制。请用 parse_document 解析本地 PDF（filePath 传项目内相对路径；文件在线上时请用户下载到项目目录后重试）；扫描件或解析失败时改走 analyze_image 视觉路径。`,
          metadata: { url, finalUrl: page.finalUrl, kind, contentType: page.contentType },
        };
      case 'image':
        return {
          title: `web_fetch: ${url.slice(0, 40)}`,
          output: `该 URL 返回图片（${page.contentType}），web_fetch 不做图像分析。请改用 analyze_image 工具做视觉分析（url 传同一地址）。`,
          metadata: { url, finalUrl: page.finalUrl, kind, contentType: page.contentType },
        };
      default:
        return {
          title: `web_fetch: ${url.slice(0, 40)}`,
          output: `不支持的响应类型：${page.contentType || '(未声明)'}。web_fetch 支持 HTML / 纯文本 / Markdown / JSON / XML；PDF 请用 parse_document，图片请用 analyze_image，需要 JS 渲染的页面请用 render_page。`,
          metadata: { url, finalUrl: page.finalUrl, kind, contentType: page.contentType },
        };
    }
  };
}

// ── render_page handler ──

export interface RenderPageHandlerDeps {
  /** Capture kernel (default: captureRenderedPage; tests inject a stub). */
  capture?: typeof captureRenderedPage;
  loadConfig?: () => SearchConfig;
  /** WP6 seam: docParser endpoint host joins the SSRF allowlist. */
  loadDocParserConfig?: () => DocParserConfig;
  /** Test/runtime seam for authoritative session permission mode lookup. */
  resolveSessionPermissionMode?: (
    sessionId: string,
    projectDir: string,
  ) => SessionPermissionMode | undefined;
}

function sameDirKey(a: string, b: string): boolean {
  return foldPathForDenyOrKey(path.resolve(a)) === foldPathForDenyOrKey(path.resolve(b));
}

function resolveRenderDiskWriteBlockReason(
  sessionId: string,
  projectDir: string,
  resolveMode?: RenderPageHandlerDeps['resolveSessionPermissionMode'],
): 'showcase-sandbox' | 'readonly' | 'discussion' | null {
  if (isShowcaseSandboxTarget({ projectDir })) return 'showcase-sandbox';
  let mode: SessionPermissionMode | undefined = resolveMode?.(sessionId, projectDir);
  if (!mode && sessionId.trim()) {
    try {
      const s = getAgentSession(sessionId.trim());
      if (s?.projectPath && sameDirKey(s.projectPath, projectDir)) mode = s.permissionMode;
    } catch {
      /* ignore in isolated tests */
    }
  }
  return mode === 'readonly' || mode === 'discussion' ? mode : null;
}

export function formatRenderPageOutput(
  url: string,
  outcome: Extract<RenderCaptureOutcome, { ok: true }>,
  includeText: boolean,
  viewOpts?: { offset?: number; focus?: string; maxChars?: number },
): string {
  const parts: string[] = [];
  if (includeText) {
    const raw = outcome.text.trim();
    if (raw.length === 0) {
      parts.push('（页面无可提取文本——可能是纯视觉页，请看截图）');
    } else if (
      viewOpts &&
      (viewOpts.offset !== undefined ||
        viewOpts.focus !== undefined ||
        viewOpts.maxChars !== undefined)
    ) {
      const cap = viewOpts.maxChars ?? RENDER_TEXT_CAP;
      const focused = viewOpts.focus ? focusFilter(raw, viewOpts.focus) : raw;
      const focusMiss = Boolean(viewOpts.focus && !focused);
      const filteredByFocus = Boolean(viewOpts.focus && !focusMiss && focused.length < raw.length);
      const viewText = focusMiss ? '' : focused;
      const offset = Math.min(viewOpts.offset ?? 0, viewText.length);
      const slice = viewText.slice(offset, offset + cap);
      const nextOffset = offset + slice.length < viewText.length ? offset + slice.length : null;
      if (slice.length > 0) parts.push(slice);
      if (offset > 0 || nextOffset !== null) {
        parts.push(
          `[分页显示：第 ${offset}–${offset + slice.length} / 共 ${viewText.length} 字符${nextOffset !== null ? `；传 offset=${nextOffset} 可继续翻页续读` : '（已读至末尾）'}]`,
        );
      }
      if (focusMiss) {
        parts.push('注：未找到匹配 focus 的段落（focusMiss）——清空 focus 重新调用可取全文。');
      } else if (filteredByFocus) {
        parts.push(
          `注：focus 已筛选页面文本（命中 ${viewText.length} / 原文 ${raw.length} 字符）；需要全文请清空 focus。`,
        );
      }
    } else {
      const { text } = capFetchedText(raw, RENDER_TEXT_CAP);
      parts.push(text.length > 0 ? text : '（页面无可提取文本——可能是纯视觉页，请看截图）');
    }
  }
  if (outcome.images.length > 0) {
    parts.push('截图:');
    parts.push(outcome.images.map((file) => `- ${file}`).join('\n'));
    parts.push(
      '注: 截图可用 analyze_image 工具做视觉分析；若 analyze_image 返回手动模式（未配视觉模型），按其提示把图+提示词转告用户手动分析后传回。',
    );
  } else {
    parts.push('截图: （本次未产出截图，见下方备注）');
  }
  if (outcome.notes.length > 0) {
    parts.push(outcome.notes.map((note) => `备注: ${note}`).join('\n'));
  }
  parts.push('---', `来源: ${url}`, `检索日期: ${today()}`);
  return parts.join('\n');
}

export function createRenderPageHandler(deps: RenderPageHandlerDeps = {}): ToolHandler {
  const capture = deps.capture ?? captureRenderedPage;
  const loadConfig = deps.loadConfig ?? readSearchConfig;
  const loadDocParserConfig = deps.loadDocParserConfig ?? readDocParserConfig;

  return async ({ params, projectDir, sessionId, abort }) => {
    const coerced = coerceRenderParams(params);
    if (!coerced.url) {
      return {
        title: 'render_page',
        output: '参数无效，请提供要渲染捕获的 URL（url 字符串，http/https）。',
        metadata: { error: 'invalid-params' },
      };
    }
    const url = coerced.url;
    const diskBlockReason = resolveRenderDiskWriteBlockReason(
      sessionId,
      projectDir,
      deps.resolveSessionPermissionMode,
    );
    const isShowcase = diskBlockReason === 'showcase-sandbox';
    const isReadonlyTempMode = diskBlockReason === 'readonly' || diskBlockReason === 'discussion';

    // `00000` showcase sandbox strictly forbids all disk writes; `readonly`/`discussion`
    // capture read-only evidence screenshots into `os.tmpdir()/closure-render-readonly-cache`
    // without touching the project directory.
    if (isShowcase && !coerced.includeText) {
      return {
        title: `render_page: ${url.slice(0, 40)}`,
        output:
          '当前处于示范书沙盒，禁止将渲染截图写入磁盘；如需仅读取页面文本，请保留 includeText: true。',
        metadata: {
          url,
          blocked: true,
          reason: 'readonly-disk-write-forbidden',
          diskBlockReason,
          images: [],
          diskWriteBlocked: true,
        },
      };
    }

    let allowlist: string[] = [];
    try {
      allowlist = researchFetchAllowlist(loadConfig(), safeLoadDocParser(loadDocParserConfig));
    } catch {
      /* Config read failure → empty allowlist (guard stays fail-closed). */
    }

    let outcome: RenderCaptureOutcome;
    try {
      outcome = await capture(url, {
        projectDir,
        expandCollapsibles: coerced.expandCollapsibles,
        includeText: coerced.includeText,
        ...(isShowcase
          ? { captureImages: false, allowDiskWrite: false }
          : isReadonlyTempMode
            ? { allowDiskWrite: false, readonlyTempCache: true }
            : {}),
        signal: abort,
        allowlist,
      });
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), url },
        'render_page: unexpected failure',
      );
      return {
        title: `render_page: ${url.slice(0, 40)}`,
        output: `渲染捕获失败：${err instanceof Error ? err.message : String(err)}。可改用 web_fetch 抓取原始 HTML。`,
        metadata: { url, error: 'unexpected' },
      };
    }

    if (!outcome.ok) {
      return {
        title: `render_page: ${url.slice(0, 40)}`,
        output: outcome.captchaRequired
          ? outcome.error
          : `${outcome.error}\n可改用 web_fetch 抓取原始 HTML（若页面不依赖 JS 渲染）。`,
        metadata: {
          url,
          error: outcome.captchaRequired ? 'captcha-required' : outcome.error,
          ...(outcome.captchaRequired
            ? {
                captchaRequired: true,
                ...(outcome.captchaKind ? { captchaKind: outcome.captchaKind } : {}),
              }
            : {}),
          ...(outcome.blocked
            ? {
                blocked: true,
                ...(outcome.blockReason ? { blockReason: outcome.blockReason } : {}),
              }
            : {}),
        },
      };
    }

    const finalOutcome = isShowcase
      ? {
          ...outcome,
          images: [],
          notes: outcome.notes.some((n) => n.includes('禁用截图写盘'))
            ? outcome.notes
            : [
                ...outcome.notes,
                '当前处于示范书沙盒，已禁用截图写盘（未写入 .closure/research-media/，仅返回内存文本）。',
              ],
        }
      : outcome;

    const rawText = finalOutcome.text.trim();
    const maxChars = coerced.maxChars ?? RENDER_TEXT_CAP;
    const focused =
      coerced.includeText && coerced.focus ? focusFilter(rawText, coerced.focus) : rawText;
    const focusMiss = Boolean(
      coerced.includeText && coerced.focus && !focused && rawText.length > 0,
    );
    const filteredByFocus = Boolean(
      coerced.includeText && coerced.focus && !focusMiss && focused.length < rawText.length,
    );
    const viewText = focusMiss ? '' : focused;
    const offset = coerced.includeText ? Math.min(coerced.offset ?? 0, viewText.length) : 0;
    const sliceLen = coerced.includeText
      ? Math.min(maxChars, Math.max(0, viewText.length - offset))
      : 0;
    const nextOffset =
      coerced.includeText && offset + sliceLen < viewText.length ? offset + sliceLen : null;

    return {
      title: `render_page: ${url.slice(0, 40)}`,
      output: formatRenderPageOutput(url, finalOutcome, coerced.includeText, {
        ...(coerced.offset !== undefined ? { offset: coerced.offset } : {}),
        ...(coerced.focus !== undefined ? { focus: coerced.focus } : {}),
        ...(coerced.maxChars !== undefined ? { maxChars: coerced.maxChars } : {}),
      }),
      metadata: {
        url,
        images: finalOutcome.images,
        notes: finalOutcome.notes,
        includeText: coerced.includeText,
        expandCollapsibles: coerced.expandCollapsibles,
        chars: coerced.includeText ? sliceLen : 0,
        totalChars: coerced.includeText ? viewText.length : 0,
        sourceTotalChars: coerced.includeText ? rawText.length : 0,
        offset,
        nextOffset,
        truncated: coerced.includeText && (offset > 0 || nextOffset !== null),
        filteredByFocus,
        focusMiss,
        ...(isShowcase ? { diskWriteBlocked: true, diskBlockReason } : {}),
        ...(isReadonlyTempMode ? { readonlyTempCache: true, diskBlockReason } : {}),
      },
    };
  };
}

// Default handlers wired into toolExecution (ids align with the agent-side
// remoteToolProxy registrations in agent/src/tool/builtin.ts).
export const webFetchHandler: ToolHandler = createWebFetchHandler();
export const renderPageHandler: ToolHandler = createRenderPageHandler();
