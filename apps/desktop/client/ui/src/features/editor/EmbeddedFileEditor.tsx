import type { ReactNode } from 'react';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { isImageFileName, isDocxFileName } from '../../shared/utils/fileType';
import { ImagePreview } from './file-editor/ImagePreview';
import { DocxPreview } from './file-editor/DocxPreview';
import { TextFileEditor } from './TextFileEditor';
import { FileConflictBanner } from './FileConflictBanner';
import type { CharacterLoreCognitionOverlay } from './characterLoreHoverExtension';
import type { ReviewHighlightQuote } from './TiptapEditor';

/**
 * 「在标签页中打开」：切到文件视图并激活该标签（W11a，design §16.2）。
 * 复用 openFile 的「已开标签 → 激活」分支（内容不覆盖）；标签不在 openFiles 时 no-op。
 */
export function openFileInTab(path: string): void {
  const state = useAppStore.getState();
  const tab = state.openFiles.find((f) => f.path === path);
  if (!tab) return;
  state.openFile(tab.path, tab.name, tab.content);
}

type EmbeddedFileEditorProps = {
  /** openFiles 中的文件路径（由页面以 openFile(..., { activate: false }) 放入）。 */
  path: string;
  className?: string;
  /** 头部标题（缺省 = 文件名）。 */
  title?: ReactNode;
  /** 头部标题下方的次级说明（可选）。 */
  subtitle?: ReactNode;
  /** 头部附加动作（排在「在标签页中打开」之前）。 */
  actions?: ReactNode;
  /** 当宿主页头已承载章节名与动作时，抑制重复的内嵌头部栏。 */
  hideHeader?: boolean;
  /** 当宿主页头已提供目录入口时，隐藏编辑器右上角悬浮目录球。 */
  hideOutline?: boolean;
  /** Read-only inline review highlights forwarded into TiptapEditor. */
  reviewHighlightQuotes?: readonly ReviewHighlightQuote[];
  /** Optional chapter-scoped character cognition blindspots for hover lore cards. */
  cognitionByCardId?: Readonly<Record<string, CharacterLoreCognitionOverlay>>;
};

/**
 * 页内嵌入编辑器（W11a，design §16.2「页内列表打开文档」）——写作页章节列、设定页文档列
 * 选中文档时在页内详情区编辑，不切 `mainView`。与 `FileEditor` 同构：冲突横幅 + 文本路由
 * （markdown 富文本 / YAML 源码 / 有损回落源码 / 只读预览），数据仍是 openFiles 里的同一
 * 标签——自动保存、脏标记、外部改动横幅、关闭确认全部沿用文件标签那一套。
 *
 * 头部：标题（缺省文件名）+ 未保存点 + 「在标签页中打开」次级钮。文件不在 openFiles
 * （读盘在途 / 标签已被关闭）时返回 null，由页面决定占位。
 *
 * 同一文件不会同时挂两个编辑器：页面视图与文件视图互斥（mainView），分屏只在文件视图。
 */
export function EmbeddedFileEditor({
  path,
  className,
  title,
  subtitle,
  actions,
  hideHeader = false,
  hideOutline = false,
  reviewHighlightQuotes,
  cognitionByCardId,
}: EmbeddedFileEditorProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const file = useAppStore((s) => s.openFiles.find((f) => f.path === path));
  const { t } = useI18n(resolvedLocale);
  if (!file) return null;

  const isText = !(
    file.kind === 'image' ||
    isImageFileName(file.name) ||
    file.kind === 'docx' ||
    isDocxFileName(file.name)
  );
  const dirty = isText && file.content !== file.savedContent;

  let body: ReactNode;
  if (file.kind === 'image' || isImageFileName(file.name)) {
    body = <ImagePreview file={file} />;
  } else if (file.kind === 'docx' || isDocxFileName(file.name)) {
    body = <DocxPreview file={file} />;
  } else {
    body = (
      <>
        <FileConflictBanner file={file} />
        <TextFileEditor
          file={file}
          hideOutline={hideOutline}
          reviewHighlightQuotes={reviewHighlightQuotes}
          cognitionByCardId={cognitionByCardId}
        />
      </>
    );
  }

  return (
    <section
      className={`closure-embedded-editor${hideHeader ? ' closure-embedded-editor--headless' : ''}${className ? ` ${className}` : ''}`}
      data-embedded-editor={file.path}
      aria-label={typeof title === 'string' ? title : file.name}
    >
      {!hideHeader && (
        <header className="closure-embedded-editor__head">
          <div className="closure-embedded-editor__titles">
            <span className="closure-embedded-editor__title">
              {title ?? file.name}
              {dirty ? (
                <span
                  className="closure-embedded-editor__dirty"
                  data-embedded-dirty
                  role="img"
                  aria-label={t('fileEditor.unsavedDot')}
                  title={t('fileEditor.unsavedDot')}
                />
              ) : null}
            </span>
            {subtitle ? (
              <span className="closure-embedded-editor__subtitle">{subtitle}</span>
            ) : null}
          </div>
          <div className="closure-embedded-editor__actions">
            {actions}
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="openInNew" />}
              data-embedded-open-in-tab
              aria-label={t('fileEditor.openInTab')}
              title={t('fileEditor.openInTab')}
              onClick={() => openFileInTab(file.path)}
            >
              <span className="closure-embedded-editor__open-label">
                {t('fileEditor.openInTab')}
              </span>
            </Button>
          </div>
        </header>
      )}
      <div className="file-editor-shell closure-embedded-editor__body">{body}</div>
    </section>
  );
}
