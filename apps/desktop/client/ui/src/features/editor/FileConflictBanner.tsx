import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { FluentIcon } from '../../shared/components/fluent';
import type { FileTab } from '../../shared/store/fileTabsSlice';

/**
 * Banner shown above a file editor when the file changed (or was deleted) on
 * disk outside the app while the tab has unsaved edits. Mirrors VSCode's
 * "file changed on disk" prompt: the user reloads from disk (discarding their
 * edits) or keeps their version (next save overwrites disk).
 *
 * F5（09-27-fluent2-writing-reviews D4）：删除文件的「仍要保存」回执修复——saveFile 返
 * false（写失败/丢 tab）时**不再**收起横幅（旧实现 .then(() => keepLocalVersion) 无视
 * 布尔：保存失败也清 externalState，磁盘上文件仍被删、编辑未落盘却没了恢复入口）。
 * 保存回执由 store 按标签与冲突身份原子确认；失败及更新的冲突保留入口。
 */
export function FileConflictBanner({ file }: { file: FileTab }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const reloadFile = useAppStore((s) => s.reloadFile);
  const keepLocalVersion = useAppStore((s) => s.keepLocalVersion);
  const saveFile = useAppStore((s) => s.saveFile);
  const { t } = useI18n(resolvedLocale);

  if (!file.externalState) return null;

  const deleted = file.externalState === 'deleted';

  return (
    <div className="file-conflict-banner" role="alert">
      <FluentIcon name={deleted ? 'delete' : 'refresh'} className="file-conflict-icon" />
      <div className="file-conflict-text">
        <strong>
          {t(deleted ? 'fileEditor.externalDeletedTitle' : 'fileEditor.externalChangedTitle')}
        </strong>
        <span>
          {t(deleted ? 'fileEditor.externalDeletedDesc' : 'fileEditor.externalChangedDesc')}
        </span>
      </div>
      <div className="file-conflict-actions">
        {deleted ? (
          <button
            type="button"
            className="file-conflict-btn file-conflict-btn--primary"
            onClick={() => {
              // CR49: the store acknowledges only the same conflict after a confirmed save.
              void saveFile(file.path, { acceptExternalChange: true });
            }}
          >
            {t('fileEditor.saveAnyway')}
          </button>
        ) : (
          <button
            type="button"
            className="file-conflict-btn file-conflict-btn--primary"
            onClick={() => {
              void reloadFile(file.path);
            }}
          >
            {t('fileEditor.reloadFromDisk')}
          </button>
        )}
        <button
          type="button"
          className="file-conflict-btn"
          onClick={() => keepLocalVersion(file.path)}
        >
          {t('fileEditor.keepMine')}
        </button>
      </div>
    </div>
  );
}
