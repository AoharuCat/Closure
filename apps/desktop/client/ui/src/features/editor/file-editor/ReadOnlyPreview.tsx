import { useAppStore } from '../../../shared/store/appStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import { FluentIcon } from '../../../shared/components/fluent';
import type { FileTab } from '../../../shared/store/fileTabsSlice';

export function ReadOnlyPreview({ file }: { file: FileTab }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  return (
    <div className="file-editor-readonly">
      <FluentIcon name="eye" />
      <p>{t('fileEditor.readOnly')}</p>
      <pre className="file-editor-readonly-content">{file.content}</pre>
    </div>
  );
}
