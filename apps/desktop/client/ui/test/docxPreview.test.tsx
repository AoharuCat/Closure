// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocxPreview, sanitizeDocxHtml } from '../src/features/editor/file-editor/DocxPreview';
import { useAppStore } from '../src/shared/store/appStore';
import type { FileTab } from '../src/shared/store/fileTabsSlice';

function makeDocxTab(content: string): FileTab {
  return {
    path: 'C:/fixture/project/draft.docx',
    name: 'draft.docx',
    content,
    savedContent: content,
    kind: 'docx',
  };
}

describe('DocxPreview — DOMPurify sanitization & anchor click interception', () => {
  const openExternalSpy = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      currentProject: {
        projectId: '00099',
        name: 'Docx Security Fixture',
        path: 'C:/fixture/project',
        type: 'novel',
      },
      resolvedLocale: 'zh-CN',
    } as never);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      system: { openExternal: openExternalSpy },
      fs: {
        docxToMarkdown: vi.fn(async () => null),
        readFile: vi.fn(async () => ''),
      },
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('strips script/iframe/object/embed/style/form tags, inline handlers, id/style attrs, and unsafe URI schemes while keeping benign mammoth markup', () => {
    const hostileHtml = [
      '<h1 id="clobber-root" style="position:fixed;inset:0">第一章</h1>',
      '<p id="body" style="color:red" onclick="window.__xss=1">安全正文 <strong>加粗</strong></p>',
      '<script>window.__xss = true;</script>',
      '<iframe src="https://evil.example/frame" srcdoc="<script>alert(1)</script>"></iframe>',
      '<object data="https://evil.example/obj.swf"></object>',
      '<embed src="https://evil.example/embed.svg" />',
      '<form action="https://evil.example/steal"><button formaction="javascript:alert(1)">Submit</button></form>',
      '<style>body { display: none; }</style>',
      '<map name="evil-map"><area shape="rect" coords="0,0,100,100" href="https://evil.example/area" /></map>',
      '<img src="x" onerror="window.__xss=2" id="img-clobber" style="width:100%" />',
      '<img src="data:image/svg+xml;base64,PHN2Zy8+" alt="svg-blocked" />',
      '<img src="data:image/png;base64,iVBORw0KGgo=" name="clobberProp" alt="embedded-png" />',
      '<a id="js-link" href="javascript:alert(1)">JS Link</a>',
      '<a href="file:///C:/Windows/win.ini">File Link</a>',
      '<a href="https://docs.example.com/guide?x=1">Safe HTTPS</a>',
      '<a href="#footnote-1">Footnote</a>',
    ].join('');

    const { container } = render(<DocxPreview file={makeDocxTab(hostileHtml)} />);
    const contentEl = container.querySelector('.docx-preview-content') as HTMLElement;
    expect(contentEl).not.toBeNull();

    // Dangerous tags completely removed
    expect(contentEl.querySelector('script')).toBeNull();
    expect(contentEl.querySelector('iframe')).toBeNull();
    expect(contentEl.querySelector('object')).toBeNull();
    expect(contentEl.querySelector('embed')).toBeNull();
    expect(contentEl.querySelector('form')).toBeNull();
    expect(contentEl.querySelector('style')).toBeNull();
    expect(contentEl.querySelector('map')).toBeNull();
    expect(contentEl.querySelector('area')).toBeNull();

    // All id / style / inline event attributes stripped; named props isolated against DOM clobbering
    expect(contentEl.querySelector('[id]')).toBeNull();
    expect(contentEl.querySelector('[style]')).toBeNull();
    expect(contentEl.querySelector('[onclick]')).toBeNull();
    expect(contentEl.querySelector('[onerror]')).toBeNull();
    expect(contentEl.querySelector('[name="clobberProp"]')).toBeNull();

    // Benign content & base64 raster image preserved (with name prefixed under SANITIZE_NAMED_PROPS)
    expect(contentEl.textContent).toContain('第一章');
    expect(contentEl.textContent).toContain('安全正文');
    expect(contentEl.querySelector('strong')?.textContent).toBe('加粗');
    const pngImg = contentEl.querySelector('img[alt="embedded-png"]');
    expect(pngImg?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(pngImg?.getAttribute('name')).toBe('user-content-clobberProp');

    // SVG data URI and javascript:/file: hrefs stripped
    const svgImg = contentEl.querySelector('img[alt="svg-blocked"]');
    expect(svgImg?.getAttribute('src')).toBeNull();
    const links = Array.from(contentEl.querySelectorAll('a'));
    const jsLink = links.find((a) => a.textContent === 'JS Link');
    const fileLink = links.find((a) => a.textContent === 'File Link');
    const safeLink = links.find((a) => a.textContent === 'Safe HTTPS');
    const hashLink = links.find((a) => a.textContent === 'Footnote');
    expect(jsLink?.getAttribute('href')).toBeNull();
    expect(fileLink?.getAttribute('href')).toBeNull();
    expect(safeLink?.getAttribute('href')).toBe('https://docs.example.com/guide?x=1');
    expect(hashLink?.getAttribute('href')).toBe('#footnote-1');

    // Direct helper check for completeness
    expect(sanitizeDocxHtml('<a href="vbscript:msgbox(1)" id="v">x</a>')).not.toContain(
      'vbscript:',
    );
    expect(sanitizeDocxHtml('<a href="vbscript:msgbox(1)" id="v">x</a>')).not.toContain('id=');
  });

  it('intercepts anchor clicks to block bare renderer navigation and only delegates safe https links to openExternal', () => {
    const html = [
      '<p class="plain">普通段落</p>',
      '<a href="https://example.com/path?q=1"><span>HTTPS Nested</span></a>',
      '<a href="http://insecure.example.com/page">HTTP Link</a>',
      '<a href="#section-2">Hash Anchor</a>',
      '<a href="javascript:alert(1)">Stripped JS Link</a>',
    ].join('');

    const { container } = render(<DocxPreview file={makeDocxTab(html)} />);
    const contentEl = container.querySelector('.docx-preview-content') as HTMLElement;

    // Clicking plain text is not prevented and does not openExternal
    const plain = contentEl.querySelector('.plain') as HTMLElement;
    const plainEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    plain.dispatchEvent(plainEv);
    expect(plainEv.defaultPrevented).toBe(false);
    expect(openExternalSpy).not.toHaveBeenCalled();

    // Clicking nested element inside HTTPS link prevents default navigation AND calls openExternal
    const nestedSpan = contentEl.querySelector('a span') as HTMLElement;
    const httpsEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    nestedSpan.dispatchEvent(httpsEv);
    expect(httpsEv.defaultPrevented).toBe(true);
    expect(openExternalSpy).toHaveBeenCalledTimes(1);
    expect(openExternalSpy).toHaveBeenCalledWith('https://example.com/path?q=1');

    // Middle-click (auxclick) on HTTPS link is prevented and does not navigate
    openExternalSpy.mockClear();
    const auxEv = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
    nestedSpan.dispatchEvent(auxEv);
    expect(auxEv.defaultPrevented).toBe(true);
    expect(openExternalSpy).not.toHaveBeenCalled();

    // Clicking HTTP link prevents navigation and does NOT call openExternal (shell enforces https-only)
    const links = Array.from(contentEl.querySelectorAll('a'));
    const httpLink = links.find((a) => a.textContent === 'HTTP Link')!;
    const httpEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    httpLink.dispatchEvent(httpEv);
    expect(httpEv.defaultPrevented).toBe(true);
    expect(openExternalSpy).not.toHaveBeenCalled();

    // Clicking hash anchor prevents default URL hash mutation and does NOT call openExternal
    const hashLink = links.find((a) => a.textContent === 'Hash Anchor')!;
    const hashEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    hashLink.dispatchEvent(hashEv);
    expect(hashEv.defaultPrevented).toBe(true);
    expect(openExternalSpy).not.toHaveBeenCalled();

    // Even if a javascript: href were somehow present on an anchor in DOM, click is prevented and blocked
    const jsLink = links.find((a) => a.textContent === 'Stripped JS Link')!;
    jsLink.setAttribute('href', 'javascript:alert(1)');
    const jsEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    jsLink.dispatchEvent(jsEv);
    expect(jsEv.defaultPrevented).toBe(true);
    expect(openExternalSpy).not.toHaveBeenCalled();

    // Verify fireEvent.click path on HTTPS anchor also works seamlessly
    const httpsAnchor = links.find((a) => a.textContent === 'HTTPS Nested')!;
    fireEvent.click(httpsAnchor);
    expect(openExternalSpy).toHaveBeenCalledTimes(1);
  });
});
