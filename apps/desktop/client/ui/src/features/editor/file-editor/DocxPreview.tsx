import { useState, useCallback, useMemo, type MouseEvent } from 'react';
import DOMPurify from 'dompurify';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../../shared/store/appStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useToastStore } from '../../../shared/store/toastStore';
import { normalizePath } from '../../../shared/utils/paths';
import { FluentIcon, Button } from '../../../shared/components/fluent';
import type { FileTab } from '../../../shared/store/fileTabsSlice';
import { callDesktopOptional } from '../../../shared/api/callDesktop';

const DOCX_ALLOWED_URI_REGEXP = /^(?:https?:|data:image\/(?:png|jpe?g|gif|webp);base64,|#)/i;
const DOCX_FORBID_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'style',
  'form',
  'base',
  'meta',
  'link',
  'map',
  'area',
];
const DOCX_FORBID_ATTR = ['id', 'style', 'srcdoc', 'formaction'];

export function sanitizeDocxHtml(rawHtml: string): string {
  const fragment = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: DOCX_FORBID_TAGS,
    FORBID_ATTR: DOCX_FORBID_ATTR,
    ALLOWED_URI_REGEXP: DOCX_ALLOWED_URI_REGEXP,
    SANITIZE_NAMED_PROPS: true,
    RETURN_DOM_FRAGMENT: true,
  });
  if (!fragment) return '';
  // DOMPurify's built-in DATA_URI_TAGS bypasses ALLOWED_URI_REGEXP on <img src="data:...">
  // (allowing data:image/svg+xml or data:text/html). Re-enforce the strict URI allowlist.
  for (const el of fragment.querySelectorAll('[src], [href], [xlink\\:href]')) {
    for (const attr of ['src', 'href', 'xlink:href']) {
      const val = el.getAttribute(attr);
      if (val !== null && !DOCX_ALLOWED_URI_REGEXP.test(val.replace(/[\u0000-\u0020]+/g, ''))) {
        el.removeAttribute(attr);
      }
    }
  }
  const host = document.createElement('div');
  host.appendChild(fragment);
  return host.innerHTML;
}

/**
 * Read-only renderer for in-project .docx files. mammoth-converted HTML is
 * stored on the tab's `content`. The toolbar exposes a single "Convert to
 * Markdown" action (top-right, mirroring the MarkdownEditor heading toolbar).
 */
export function DocxPreview({ file }: { file: FileTab }) {
  const { currentProject, resolvedLocale, openFile, refreshWordCount } = useAppStore(
    useShallow((s) => ({
      currentProject: s.currentProject,
      resolvedLocale: s.resolvedLocale,
      openFile: s.openFile,
      refreshWordCount: s.refreshWordCount,
    })),
  );
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);
  const [converting, setConverting] = useState(false);

  const sanitizedHtml = useMemo(() => sanitizeDocxHtml(file.content ?? ''), [file.content]);

  const handlePreviewClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Node | null;
    const anchor =
      target instanceof Element
        ? target.closest('a')
        : (target?.parentElement?.closest('a') ?? null);
    if (!anchor || !event.currentTarget.contains(anchor)) return;
    // Always intercept anchor navigation inside the privileged Electron renderer window.
    event.preventDefault();
    if (event.type !== 'click') return;
    const rawHref = anchor.getAttribute('href')?.trim() ?? '';
    if (!rawHref || rawHref.startsWith('#') || !/^https:\/\//i.test(rawHref)) return;
    try {
      const parsed = new URL(rawHref);
      if (parsed.protocol === 'https:' && parsed.hostname) {
        callDesktopOptional('system', 'openExternal', parsed.toString());
      }
    } catch {
      // Malformed href — navigation already prevented above.
    }
  }, []);

  const handleConvert = useCallback(async () => {
    if (converting || !currentProject?.path) return;
    setConverting(true);
    try {
      const mdPath = await callDesktopOptional(
        'fs',
        'docxToMarkdown',
        file.path,
        currentProject.path,
      );
      if (!mdPath) {
        showToast(t('fileEditor.docxConvertFailed'), 'error');
        return;
      }
      const content = (await callDesktopOptional('fs', 'readFile', mdPath)) ?? '';
      const name = mdPath.split(/[\\/]/).pop() ?? mdPath;
      openFile(normalizePath(mdPath), name, content, { kind: 'text' });
      void refreshWordCount();
      showToast(t('fileEditor.docxConverted', { name }), 'success');
    } catch {
      showToast(t('fileEditor.docxConvertFailed'), 'error');
    } finally {
      setConverting(false);
    }
  }, [converting, currentProject?.path, file.path, openFile, refreshWordCount, showToast, t]);

  return (
    <div className="file-editor-docx">
      <div className="docx-preview-toolbar" role="toolbar" aria-label={file.name}>
        <span className="docx-preview-name">{file.name}</span>
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="docx-preview-convert"
          onClick={handleConvert}
          disabled={converting}
        >
          <FluentIcon name="document" />
          {t('fileEditor.convertToMd')}
        </Button>
      </div>
      <div className="docx-preview-body">
        {/* Sanitize mammoth HTML via DOMPurify and intercept anchor clicks to
            prevent XSS, DOM clobbering, and unintended renderer navigation. */}
        <div
          className="docx-preview-content"
          onClick={handlePreviewClick}
          onAuxClick={handlePreviewClick}
          dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
        />
      </div>
    </div>
  );
}
