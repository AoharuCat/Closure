import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { PanelEmpty } from '../../shared/components/panel';
import { formatTime } from './utils';

/**
 * 输出台内容流（WP-8B 去叠层：清空动作已上提至 BottomPanel 顶栏动作区，此处不再堆叠二级工具条）。
 * 空态走共享安静表面 `PanelEmpty`（`decorated={false}`）。
 */
export function OutputPanel() {
  const { outputEntries, resolvedLocale } = useAppStore(
    useShallow((s) => ({
      outputEntries: s.outputEntries,
      resolvedLocale: s.resolvedLocale,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  return (
    <div className="output-console" role="log" aria-live="polite">
      <div className="output-console-stream">
        {outputEntries.length === 0 ? (
          <PanelEmpty
            className="output-console-empty"
            iconName="code"
            decorated={false}
            title={t('bottomPanel.noOutput')}
          />
        ) : (
          outputEntries.map((entry) => (
            <div key={entry.id} className="output-console-line" data-level={entry.level}>
              <span className="output-console-time">
                {formatTime(entry.timestamp, resolvedLocale)}
              </span>
              <span className="output-console-scope">{entry.scope}</span>
              <span className="output-console-message">{entry.message}</span>
              {entry.detail ? <span className="output-console-detail">{entry.detail}</span> : null}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
