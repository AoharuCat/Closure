import {
  Fragment,
  memo,
  useMemo,
  type HTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { marked, type Token, type Tokens } from 'marked';
import { sanitizeAgentDisplayContent } from '../../utils/markdown';
import './shells.css';

export interface MarkdownViewProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Markdown source text to render safely as React elements (never uses dangerouslySetInnerHTML). */
  content: string;
  /** Render single newlines as `<br />` (default false). */
  breaks?: boolean;
  /** Compact typography for sidebars, drawers, and cards (default false). */
  compact?: boolean;
  /** Strip leaked agent/MCP protocol placeholders outside code spans (default true). */
  sanitizeAgentTags?: boolean;
  /** Render safe remote/app images when true; otherwise render alt text only (default false). */
  allowImages?: boolean;
  /** Optional click interceptor for validated links. */
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
}

const SAFE_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const SAFE_IMAGE_SCHEMES = new Set(['http:', 'https:', 'closure-media:', 'orison-file:']);
const DANGEROUS_HTML_BLOCK_RE =
  /<(script|style|iframe|object|embed|form|meta|link)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?(?:script|style|iframe|object|embed|form|meta|link)\b[^>]*\/?>/gi;
const DANGEROUS_EVENT_TAG_RE = /<[a-z][^>]*\bon[a-z]+\s*=[^>]*>/gi;

function decodeSafeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number.parseInt(num, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });
}

/** Validate link URLs strictly against an explicit protocol allowlist (blocks javascript:/data:/vbscript:/protocol-relative/UNC). */
export function sanitizeMarkdownHref(rawHref: string | undefined | null): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim().replace(/[\u0000-\u001f\u007f]/g, '');
  if (!trimmed) return null;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.startsWith('\\\\')) {
    return null;
  }
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    return SAFE_LINK_SCHEMES.has(parsed.protocol.toLowerCase()) ? trimmed : null;
  } catch {
    return null;
  }
}

function sanitizeMarkdownImageSrc(rawSrc: string | undefined | null): string | null {
  if (!rawSrc) return null;
  const trimmed = rawSrc.trim().replace(/[\u0000-\u001f\u007f]/g, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return SAFE_IMAGE_SCHEMES.has(parsed.protocol.toLowerCase()) ? trimmed : null;
  } catch {
    return null;
  }
}

function sanitizeRawHtmlAsPlainText(raw: string): string {
  return raw.replace(DANGEROUS_HTML_BLOCK_RE, '').replace(DANGEROUS_EVENT_TAG_RE, '').trim();
}

interface RenderContext {
  allowImages: boolean;
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
}

function renderInlineTokens(
  tokens: readonly Token[] | undefined,
  ctx: RenderContext,
  keyPrefix: string,
): ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  const out: ReactNode[] = [];

  tokens.forEach((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'text': {
        const textToken = token as Tokens.Text;
        if (textToken.tokens && textToken.tokens.length > 0) {
          out.push(<Fragment key={key}>{renderInlineTokens(textToken.tokens, ctx, key)}</Fragment>);
        } else {
          out.push(<Fragment key={key}>{decodeSafeEntities(textToken.text)}</Fragment>);
        }
        break;
      }
      case 'escape': {
        const esc = token as Tokens.Escape;
        out.push(<Fragment key={key}>{decodeSafeEntities(esc.text)}</Fragment>);
        break;
      }
      case 'strong': {
        const strong = token as Tokens.Strong;
        out.push(<strong key={key}>{renderInlineTokens(strong.tokens, ctx, key)}</strong>);
        break;
      }
      case 'em': {
        const em = token as Tokens.Em;
        out.push(<em key={key}>{renderInlineTokens(em.tokens, ctx, key)}</em>);
        break;
      }
      case 'del': {
        const del = token as Tokens.Del;
        out.push(<del key={key}>{renderInlineTokens(del.tokens, ctx, key)}</del>);
        break;
      }
      case 'codespan': {
        const code = token as Tokens.Codespan;
        out.push(
          <code key={key} className="closure-markdown-view__code-inline">
            {decodeSafeEntities(code.text)}
          </code>,
        );
        break;
      }
      case 'br': {
        out.push(<br key={key} />);
        break;
      }
      case 'link': {
        const link = token as Tokens.Link;
        const safeHref = sanitizeMarkdownHref(link.href);
        const label = link.tokens?.length
          ? renderInlineTokens(link.tokens, ctx, key)
          : decodeSafeEntities(link.text);
        if (!safeHref) {
          out.push(<span key={key}>{label}</span>);
        } else {
          const isExternal = /^https?:/i.test(safeHref);
          out.push(
            <a
              key={key}
              href={safeHref}
              title={link.title ?? undefined}
              className="closure-markdown-view__link"
              target={isExternal ? '_blank' : undefined}
              rel={isExternal ? 'noopener noreferrer' : undefined}
              onClick={ctx.onLinkClick ? (e) => ctx.onLinkClick?.(safeHref, e) : undefined}
            >
              {label}
            </a>,
          );
        }
        break;
      }
      case 'image': {
        const img = token as Tokens.Image;
        const safeSrc = ctx.allowImages ? sanitizeMarkdownImageSrc(img.href) : null;
        if (safeSrc) {
          out.push(
            <img
              key={key}
              src={safeSrc}
              alt={img.text ?? ''}
              title={img.title ?? undefined}
              loading="lazy"
              className="closure-markdown-view__image"
            />,
          );
        } else if (img.text) {
          out.push(<span key={key}>{img.text}</span>);
        }
        break;
      }
      case 'html': {
        const html = token as Tokens.HTML;
        const safeText = sanitizeRawHtmlAsPlainText(html.text);
        if (safeText) out.push(<Fragment key={key}>{safeText}</Fragment>);
        break;
      }
      default: {
        const raw = 'text' in token && typeof token.text === 'string' ? token.text : '';
        if (raw) out.push(<Fragment key={key}>{decodeSafeEntities(raw)}</Fragment>);
        break;
      }
    }
  });

  return out;
}

function renderHeading(depth: number, key: string, children: ReactNode): ReactNode {
  const level = Math.min(6, Math.max(1, depth));
  const className = `closure-markdown-view__heading closure-markdown-view__heading--${level}`;
  switch (level) {
    case 1:
      return (
        <h1 key={key} className={className}>
          {children}
        </h1>
      );
    case 2:
      return (
        <h2 key={key} className={className}>
          {children}
        </h2>
      );
    case 3:
      return (
        <h3 key={key} className={className}>
          {children}
        </h3>
      );
    case 4:
      return (
        <h4 key={key} className={className}>
          {children}
        </h4>
      );
    case 5:
      return (
        <h5 key={key} className={className}>
          {children}
        </h5>
      );
    default:
      return (
        <h6 key={key} className={className}>
          {children}
        </h6>
      );
  }
}

function renderBlockTokens(
  tokens: readonly Token[] | undefined,
  ctx: RenderContext,
  keyPrefix: string,
): ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  const out: ReactNode[] = [];

  tokens.forEach((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'space':
      case 'def':
        break;
      case 'heading': {
        const heading = token as Tokens.Heading;
        out.push(renderHeading(heading.depth, key, renderInlineTokens(heading.tokens, ctx, key)));
        break;
      }
      case 'paragraph': {
        const para = token as Tokens.Paragraph;
        out.push(
          <p key={key} className="closure-markdown-view__p">
            {renderInlineTokens(para.tokens, ctx, key)}
          </p>,
        );
        break;
      }
      case 'text': {
        const textToken = token as Tokens.Text;
        out.push(
          <p key={key} className="closure-markdown-view__p">
            {textToken.tokens?.length
              ? renderInlineTokens(textToken.tokens, ctx, key)
              : decodeSafeEntities(textToken.text)}
          </p>,
        );
        break;
      }
      case 'code': {
        const code = token as Tokens.Code;
        out.push(
          <pre key={key} className="closure-markdown-view__pre" data-lang={code.lang || undefined}>
            <code>{code.text}</code>
          </pre>,
        );
        break;
      }
      case 'blockquote': {
        const quote = token as Tokens.Blockquote;
        out.push(
          <blockquote key={key} className="closure-markdown-view__blockquote">
            {renderBlockTokens(quote.tokens, ctx, key)}
          </blockquote>,
        );
        break;
      }
      case 'list': {
        const list = token as Tokens.List;
        const items = list.items.map((item, itemIdx) => {
          const itemKey = `${key}-li-${itemIdx}`;
          return (
            <li key={itemKey}>
              {item.task && (
                <input
                  type="checkbox"
                  checked={Boolean(item.checked)}
                  readOnly
                  tabIndex={-1}
                  aria-hidden="true"
                />
              )}
              {renderBlockTokens(item.tokens, ctx, itemKey)}
            </li>
          );
        });
        out.push(
          list.ordered ? (
            <ol
              key={key}
              start={typeof list.start === 'number' ? list.start : undefined}
              className="closure-markdown-view__list"
            >
              {items}
            </ol>
          ) : (
            <ul key={key} className="closure-markdown-view__list">
              {items}
            </ul>
          ),
        );
        break;
      }
      case 'table': {
        const table = token as Tokens.Table;
        out.push(
          <div key={key} className="closure-markdown-view__table-wrap">
            <table className="closure-markdown-view__table">
              <thead>
                <tr>
                  {table.header.map((cell, ci) => (
                    <th
                      key={`${key}-h-${ci}`}
                      style={
                        table.align[ci] ? { textAlign: table.align[ci] ?? undefined } : undefined
                      }
                    >
                      {renderInlineTokens(cell.tokens, ctx, `${key}-h-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, ri) => (
                  <tr key={`${key}-r-${ri}`}>
                    {row.map((cell, ci) => (
                      <td
                        key={`${key}-r-${ri}-c-${ci}`}
                        style={
                          table.align[ci] ? { textAlign: table.align[ci] ?? undefined } : undefined
                        }
                      >
                        {renderInlineTokens(cell.tokens, ctx, `${key}-r-${ri}-c-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        break;
      }
      case 'hr': {
        out.push(<hr key={key} className="closure-markdown-view__hr" />);
        break;
      }
      case 'html': {
        const html = token as Tokens.HTML;
        const safeText = sanitizeRawHtmlAsPlainText(html.text);
        if (safeText) {
          out.push(
            <p key={key} className="closure-markdown-view__p">
              {safeText}
            </p>,
          );
        }
        break;
      }
      default: {
        const raw = 'raw' in token && typeof token.raw === 'string' ? token.raw.trim() : '';
        if (raw) {
          out.push(
            <p key={key} className="closure-markdown-view__p">
              {decodeSafeEntities(raw)}
            </p>,
          );
        }
        break;
      }
    }
  });

  return out;
}

/**
 * Pure React AST Markdown renderer (W4A):
 * - Zero `dangerouslySetInnerHTML`, zero `react-markdown`/`rehype-raw`
 * - Uses `marked.lexer()` AST + React element tree with strict URL/HTML XSS guards
 * - Preserves benign novel prose like `<系统提示：...>` while neutralizing `<script>`/`javascript:`
 */
export const MarkdownView = memo(function MarkdownView({
  content,
  breaks = false,
  compact = false,
  sanitizeAgentTags = true,
  allowImages = false,
  onLinkClick,
  className,
  ...rest
}: MarkdownViewProps) {
  const tokens = useMemo(() => {
    if (!content) return [];
    const normalized = sanitizeAgentTags ? sanitizeAgentDisplayContent(content) : content;
    return marked.lexer(normalized, { gfm: true, breaks });
  }, [breaks, content, sanitizeAgentTags]);

  const rendered = useMemo(
    () => renderBlockTokens(tokens, { allowImages, onLinkClick }, 'md'),
    [allowImages, onLinkClick, tokens],
  );

  if (!content) return null;

  return (
    <div
      {...rest}
      className={[
        'closure-markdown-view',
        compact ? 'closure-markdown-view--compact' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {rendered}
    </div>
  );
});
