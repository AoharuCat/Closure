import type { TavernDetectedExtension } from '@closure/shared-contracts';
import { Badge } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  getTavernExtensionDetail,
  getTavernExtensionHandlingLabel,
  getTavernExtensionTitle,
} from './tavernCompatI18n';

export interface TavernExtensionInspectionBannerProps {
  extensions?: readonly TavernDetectedExtension[];
  affectedEntryCount?: number;
  onDismiss?: () => void;
}

function handlingBadgeColor(
  handling: TavernDetectedExtension['handling'],
): 'danger' | 'warning' | 'success' {
  if (handling === 'security_blocked') return 'danger';
  if (handling === 'declarative_mapped') return 'success';
  return 'warning';
}

export function TavernExtensionInspectionBanner({
  extensions,
  affectedEntryCount = 0,
  onDismiss,
}: TavernExtensionInspectionBannerProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  if (!extensions || extensions.length === 0) return null;

  const hasSecurityBlocked = extensions.some((ext) => ext.handling === 'security_blocked');
  const title = t(
    hasSecurityBlocked
      ? 'tavernCompat.presets.extensions.bannerTitleBlocked'
      : 'tavernCompat.presets.extensions.bannerTitleAdvisory',
    { count: extensions.length },
  );

  const listNode = (
    <ul className="tavern-extension-list">
      {extensions.map((ext, idx) => (
        <li
          key={`${ext.kind}-${ext.location}-${idx}`}
          className="tavern-extension-item"
          data-testid={`tavern-extension-item-${ext.handling}`}
        >
          <Badge appearance="tint" color={handlingBadgeColor(ext.handling)} size="small">
            {getTavernExtensionHandlingLabel(t, ext.handling)}
          </Badge>
          <span className="tavern-extension-item__title">{getTavernExtensionTitle(t, ext)}</span>
          <span className="tavern-extension-item__detail">
            {ext.kind === 'xiaobai_ext' ? ext.summary : getTavernExtensionDetail(t, ext)}
            {ext.kind === 'xiaobai_ext' && affectedEntryCount > 0
              ? ` ${t('tavernCompat.presets.extensions.affectedEntriesNote', {
                  count: affectedEntryCount,
                })}`
              : ''}
          </span>
        </li>
      ))}
    </ul>
  );

  if (hasSecurityBlocked) {
    return (
      <AlertBanner
        intent="error"
        compact
        title={title}
        onDismiss={onDismiss}
        data-testid="tavern-extension-inspection-banner"
      >
        {listNode}
      </AlertBanner>
    );
  }

  return (
    <InlineNotice
      intent="info"
      iconName="shield"
      compact
      title={title}
      onDismiss={onDismiss}
      data-testid="tavern-extension-inspection-banner"
    >
      {listNode}
    </InlineNotice>
  );
}
