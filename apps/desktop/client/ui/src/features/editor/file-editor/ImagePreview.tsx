import { useEffect, useMemo, useState } from 'react';
import { ImageOffRegular } from '@fluentui/react-icons';
import type { FileTab } from '../../../shared/store/fileTabsSlice';

const SAFE_PROTOCOL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico)$/i;
const FORBIDDEN_INTERNAL_SEGMENTS = new Set(['.git', '.closure', '.orison']);
const WINDOWS_DRIVE_RE = /^[A-Za-z]:$/;

/**
 * Resolve a safe `closure-file:///` URL for local raster images to avoid
 * IPC base64 round-trips (`read-file-binary`) in editor previews.
 * Falls back to `dataUrl` when the path is non-local, internal, or non-raster (e.g. SVG).
 */
export function resolveEditorImageUrl(
  filePath: string | undefined,
  dataUrl?: string,
): string | null {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
  const isAbsolute = /^(?:[A-Za-z]:[\\/]|\/)/.test(trimmed);
  if (isAbsolute && !trimmed.includes('\0') && SAFE_PROTOCOL_IMAGE_EXT_RE.test(trimmed)) {
    const normalized = trimmed.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = normalized.split('/').filter(Boolean);
    const hasTraversalOrInternal = segments.some((seg) => {
      const folded = seg
        .trim()
        .toLowerCase()
        .replace(/[. ]+$/u, '');
      return seg === '..' || FORBIDDEN_INTERNAL_SEGMENTS.has(folded);
    });
    if (segments.length > 0 && !hasTraversalOrInternal) {
      const encoded = segments
        .map((seg, idx) =>
          idx === 0 && WINDOWS_DRIVE_RE.test(seg) ? seg : encodeURIComponent(seg),
        )
        .join('/');
      return `closure-file:///${encoded}`;
    }
  }
  return dataUrl || null;
}

export function ImagePreview({ file }: { file: FileTab }) {
  const primarySrc = useMemo(
    () => resolveEditorImageUrl(file.path, file.dataUrl),
    [file.path, file.dataUrl],
  );
  const [fallbackToDataUrl, setFallbackToDataUrl] = useState(false);

  useEffect(() => {
    setFallbackToDataUrl(false);
  }, [file.path, file.dataUrl]);

  const src = fallbackToDataUrl ? (file.dataUrl ?? null) : primarySrc;

  if (!src) {
    return (
      <div className="file-editor-readonly">
        <ImageOffRegular aria-hidden="true" />
        <p>{file.name}</p>
      </div>
    );
  }

  return (
    <div className="file-editor-image">
      <img
        className="file-editor-image-content"
        src={src}
        alt={file.name}
        decoding="async"
        onError={() => {
          if (!fallbackToDataUrl && file.dataUrl && file.dataUrl !== src) {
            setFallbackToDataUrl(true);
          }
        }}
      />
    </div>
  );
}
