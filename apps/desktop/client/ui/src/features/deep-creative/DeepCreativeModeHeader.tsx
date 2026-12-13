import type { ReactNode } from 'react';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Tab, TabList } from '../../shared/components/fluent';
import type { DeepInquiryWorkbenchMode } from '../../shared/store/deepInquirySlice';

export interface DeepCreativeModeHeaderProps {
  mode: DeepInquiryWorkbenchMode;
  onSelectMode: (mode: DeepInquiryWorkbenchMode) => void;
  actions?: ReactNode;
  className?: string;
  'data-testid'?: string;
}

/**
 * Shared 3-tab Fluent navigation bar across Deep Inquiry, Deep Read, and
 * Archived Activities so all modes share identical TabList geometry and motion.
 */
export function DeepCreativeModeHeader({
  mode,
  onSelectMode,
  actions,
  className,
  'data-testid': testId,
}: DeepCreativeModeHeaderProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  return (
    <div
      className={['di-workbench__topbar', className].filter(Boolean).join(' ')}
      data-testid={testId ?? 'di-mode-header'}
    >
      <TabList
        size="small"
        appearance="subtle"
        className="di-pill-row di-mode-tablist"
        aria-label={t('deepCreative.entry.label')}
        selectedValue={mode}
        onTabSelect={(_, data) => {
          if (data.value === 'inquiry' || data.value === 'read' || data.value === 'legacy') {
            onSelectMode(data.value);
          }
        }}
      >
        <Tab
          value="inquiry"
          className={`di-mode-tab${mode === 'inquiry' ? ' is-active' : ''}`}
          data-testid="di-mode-inquiry"
        >
          {t('deepCreative.v2.modeInquiry')}
        </Tab>
        <Tab
          value="read"
          className={`di-mode-tab${mode === 'read' ? ' is-active' : ''}`}
          data-testid="di-mode-read"
        >
          {t('deepCreative.v2.modeRead')}
        </Tab>
        <Tab
          value="legacy"
          className={`di-mode-tab di-mode-tab--legacy${mode === 'legacy' ? ' is-active' : ''}`}
          data-testid="di-mode-legacy"
        >
          {t('deepCreative.v2.modeLegacyArchive')}
        </Tab>
      </TabList>

      {actions ? <div className="di-workbench__topbar-actions">{actions}</div> : null}
    </div>
  );
}
