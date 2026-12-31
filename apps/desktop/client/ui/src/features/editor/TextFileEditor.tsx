import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { getFileExtension } from '../../shared/utils/fileType';
import { isMarkdownRoundTripLossy } from '../../shared/utils/markdown';
import type { FileTab } from '../../shared/store/fileTabsSlice';
import {
  documentBufferRegistry,
  HUGE_DOC_WINDOW_CHARS,
} from '../../shared/store/documentBufferRegistry';
import { normalizeRelativePathForCompare } from '../../shared/store/canonicalProjectPath';
import { MarkdownEditor } from './file-editor/MarkdownEditor';
import { CodeEditor } from './file-editor/CodeEditor';
import { ReadOnlyPreview } from './file-editor/ReadOnlyPreview';
import { SourceModeBanner } from './SourceModeBanner';
import type { CharacterLoreCognitionOverlay } from './characterLoreHoverExtension';
import type { ReviewHighlightQuote } from './TiptapEditor';

// File-tab IDs are process-local and unique. Keep the source route across editor remounts, too.
const sourceRangeTabs = new Set<string>();
const MANAGED_CANON_SHARD_RE = /(?:^|\/)canon\/(?:outline|scenes|cards|promises)\.yaml$/;

export function isManagedProjectDocumentUiPath(fileName: string, filePath: string): boolean {
  if (normalizeRelativePathForCompare(fileName, { basePath: filePath }) === 'project.yaml')
    return true;
  return MANAGED_CANON_SHARD_RE.test(filePath.replace(/\\/g, '/').toLowerCase());
}

/**
 * Text-file routing shared by the main pane and split panes: YAML gets the
 * source editor, markdown-like files get the rich editor — unless the on-disk
 * content wouldn't survive the rich editor's schema (tables, images, raw HTML,
 * front-matter), in which case the tab falls back to the source editor with a
 * notice instead of silently corrupting the file on the next autosave.
 */
export function TextFileEditor({
  file,
  hideOutline = false,
  reviewHighlightQuotes,
  cognitionByCardId,
}: {
  file: FileTab;
  hideOutline?: boolean;
  reviewHighlightQuotes?: readonly ReviewHighlightQuote[];
  cognitionByCardId?: Readonly<Record<string, CharacterLoreCognitionOverlay>>;
}) {
  const ext = getFileExtension(file.name);
  const isManagedProjectDocument = isManagedProjectDocumentUiPath(file.name, file.path);
  const isYaml = ext === 'yaml' || ext === 'yml';
  const isMarkdownLike = ext === 'md' || ext === 'txt' || ext === 'text' || ext === '';
  const bufferMeta = useSyncExternalStore(
    useCallback((cb) => documentBufferRegistry.subscribe(file.path, cb), [file.path]),
    useCallback(() => documentBufferRegistry.getMeta(file.path), [file.path]),
  );

  // Once flagged, a tab stays in source mode for its lifetime — no flapping
  // back to rich text mid-session when the offending construct is edited away.
  // Reopening the tab (new id) re-evaluates.
  const lossyTabsRef = useRef<Set<string>>(new Set());
  if (file.reveal?.sourceRange) sourceRangeTabs.add(file.id);
  // Keyed on savedContent (the on-disk truth), not content: recomputes only on
  // save/reload, never per keystroke. Also catches external reloads / agent
  // patches that introduce rich constructs while the tab is open.
  const lossy = useMemo(() => {
    if (!isMarkdownLike) return false;
    if (lossyTabsRef.current.has(file.id)) return true;
    if (isMarkdownRoundTripLossy(file.savedContent)) {
      lossyTabsRef.current.add(file.id);
      return true;
    }
    return false;
  }, [isMarkdownLike, file.id, file.savedContent]);

  // Stable across chunked streaming: only files whose full size exceeds HUGE_DOC_WINDOW_CHARS (>2MB)
  // route to windowed CodeEditor, preventing 512KB–2MB files from flapping mid-stream.
  const isHugeWindowedDoc =
    file.savedContent.length > HUGE_DOC_WINDOW_CHARS || Boolean(bufferMeta?.hugeWindowMode);

  if (isManagedProjectDocument) return <ReadOnlyPreview file={file} />;
  if (isYaml || isHugeWindowedDoc) return <CodeEditor key={file.id} file={file} />;
  if (!isMarkdownLike) return <ReadOnlyPreview file={file} />;
  if (lossy) {
    return (
      <>
        <SourceModeBanner />
        <CodeEditor key={file.id} file={file} />
      </>
    );
  }
  if (sourceRangeTabs.has(file.id)) return <CodeEditor key={file.id} file={file} />;
  return (
    <MarkdownEditor
      key={file.id}
      file={file}
      hideOutline={hideOutline}
      reviewHighlightQuotes={reviewHighlightQuotes}
      cognitionByCardId={cognitionByCardId}
    />
  );
}
