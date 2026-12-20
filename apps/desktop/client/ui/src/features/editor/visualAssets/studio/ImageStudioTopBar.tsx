import { memo, type ReactNode, type RefObject } from 'react';
import type { ImageStudioView } from '@closure/shared-contracts/contracts/image-studio';
import {
  Badge,
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Tab,
  TabList,
  Tooltip,
} from '../../../../shared/components/fluent';
import type { SettingsSection } from '../../../../shared/store/panelsSlice';
import { notifySandboxReadonly } from '../../../tour/sandboxGuard';
import { BossBlurToggleButton } from './SafeVisualImage';
import type { VisualStudioWorkspaceTab3 } from './imageStudioHelpers';

export interface ImageStudioTopBarProps {
  workspaceTab: VisualStudioWorkspaceTab3;
  onSelectWorkspaceTab: (tab: VisualStudioWorkspaceTab3) => void;
  runningJobCount: number;
  view: ImageStudioView | null;
  busy: boolean;
  isSandboxShowcase: boolean;
  locale: string;
  detailOpen: boolean;
  onToggleDetail: () => void;
  contextOpen: boolean;
  onToggleContext: () => void;
  contextDetails: ReactNode;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onImportFile: (file: File) => void;
  onSaveDraft: () => void;
  onLoadLegacy: () => void;
  openSettingsSection?: (section: SettingsSection) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const WORKSPACE_TABS: readonly VisualStudioWorkspaceTab3[] = ['create', 'batch', 'publish'];

/** 3-tab Visual Studio top bar (`create` / `batch` / `publish`). */
export const ImageStudioTopBar = memo(function ImageStudioTopBar({
  workspaceTab,
  onSelectWorkspaceTab,
  runningJobCount,
  view,
  busy,
  isSandboxShowcase,
  locale,
  detailOpen,
  onToggleDetail,
  contextDetails,
  fileInputRef,
  onImportFile,
  onSaveDraft,
  onLoadLegacy,
  openSettingsSection,
  t,
}: ImageStudioTopBarProps) {
  const resolveTabLabel = (tab: VisualStudioWorkspaceTab3): string => {
    if (tab === 'create') {
      const key = 'imageStudio.workbench.workspaceTab.create';
      const translated = t(key);
      if (translated && translated !== key) return translated;
      return `${t('imageStudio.workbench.submode.compose')} · ${t('imageStudio.workbench.submode.director')}`;
    }
    if (tab === 'batch') {
      const base = t('imageStudio.workbench.submode.batch');
      return runningJobCount > 0 ? `${base} (${runningJobCount})` : base;
    }
    return t('imageStudio.workbench.submode.publish');
  };

  return (
    <div className="image-studio-topbar vs-topbar" data-studio-topbar="true">
      <TabList
        size="small"
        className="image-studio-tabs vs-submode-tabs"
        data-testid="vs-primary-tabs"
        selectedValue={workspaceTab}
        aria-label={t('imageStudio.workbench.tabsLabel')}
        onTabSelect={(_, data) => {
          const next = data.value as VisualStudioWorkspaceTab3;
          if (WORKSPACE_TABS.includes(next)) {
            onSelectWorkspaceTab(next);
          }
        }}
      >
        {WORKSPACE_TABS.map((tab) => (
          <Tab
            key={tab}
            value={tab}
            data-workspace-tab={tab}
            data-submode-tab={tab === 'create' ? 'compose' : tab}
          >
            {resolveTabLabel(tab)}
          </Tab>
        ))}
      </TabList>

      <header className="image-studio-toolbar vs-toolbar-actions">
        {isSandboxShowcase && (
          <Badge
            size="medium"
            appearance="tint"
            color="informative"
            className="vs-topbar-sandbox-badge"
            data-testid="image-studio-sandbox-readonly-banner"
            title={t('imageStudio.sandbox.readonlyBanner')}
            aria-label={t('imageStudio.sandbox.readonlyBannerCompact')}
          >
            {t('agent.sandboxReadonlyBadge')}
          </Badge>
        )}
        <BossBlurToggleButton compact t={t} />
        {view?.context &&
          (() => {
            const contextLabel = t(
              view.contextStale ? 'imageStudio.contextStale' : 'imageStudio.contextPrepared',
            );
            return (
              <Popover withArrow positioning="below-end">
                <PopoverTrigger disableButtonEnhancement>
                  <Button
                    size="small"
                    appearance="subtle"
                    className="vs-topbar-icon-btn"
                    icon={<FluentIcon name={view.contextStale ? 'warning' : 'check'} />}
                    aria-label={contextLabel}
                    title={contextLabel}
                    data-studio-context-trigger="true"
                  />
                </PopoverTrigger>
                <PopoverSurface>{contextDetails}</PopoverSurface>
              </Popover>
            );
          })()}
        <span className="vs-toolbar-divider" aria-hidden="true" />
        <Button
          size="small"
          appearance="subtle"
          className="vs-topbar-adaptive-btn"
          icon={<FluentIcon name="upload" />}
          title={t('imageStudio.import')}
          disabled={!view || busy}
          aria-disabled={isSandboxShowcase || undefined}
          onClick={() => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(locale);
              return;
            }
            fileInputRef.current?.click();
          }}
        >
          <span className="vs-topbar-compact-label">{t('imageStudio.import')}</span>
        </Button>
        {(() => {
          const saveLabel = t('imageStudio.save');
          return (
            <Tooltip label={saveLabel}>
              <Button
                size="small"
                appearance="subtle"
                className="vs-topbar-icon-btn"
                icon={<FluentIcon name="save" />}
                aria-label={saveLabel}
                title={saveLabel}
                data-testid="vs-save-draft-btn"
                disabled={!view || busy}
                aria-disabled={isSandboxShowcase || undefined}
                onClick={() => {
                  if (isSandboxShowcase) {
                    notifySandboxReadonly(locale);
                    return;
                  }
                  onSaveDraft();
                }}
              />
            </Tooltip>
          );
        })()}
        <Button
          size="small"
          appearance={detailOpen ? 'secondary' : 'subtle'}
          className="vs-topbar-adaptive-btn"
          aria-pressed={detailOpen}
          icon={<FluentIcon name="info" />}
          title={t('imageStudio.workbench.detail.openButton')}
          data-testid="vs-open-detail-pane-btn"
          onClick={onToggleDetail}
        >
          <span className="vs-topbar-compact-label">
            {t('imageStudio.workbench.detail.openButton')}
          </span>
        </Button>
        <Menu positioning="below-end">
          <MenuTrigger disableButtonEnhancement>
            <Button
              size="small"
              appearance="subtle"
              className="vs-topbar-icon-btn"
              icon={<FluentIcon name="more" />}
              aria-label={t('imageStudio.workbench.topbar.moreActions')}
              title={t('imageStudio.workbench.topbar.moreActions')}
              data-testid="vs-topbar-more-btn"
            />
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem
                icon={<FluentIcon name="history" />}
                data-testid="vs-open-legacy-media-btn"
                onClick={onLoadLegacy}
              >
                {t('imageStudio.legacy')}
              </MenuItem>
              <MenuItem
                icon={<FluentIcon name="book" />}
                data-testid="vs-open-dictionary-settings-btn"
                onClick={() => openSettingsSection?.('studio-dictionary')}
              >
                {t('imageStudio.workbench.topbar.dictionarySettings')}
              </MenuItem>
              <MenuItem
                icon={<FluentIcon name="settings" />}
                data-testid="vs-open-service-settings-btn"
                onClick={() => openSettingsSection?.('studio-service')}
              >
                {t('settings.studioService')}
              </MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) onImportFile(file);
            event.target.value = '';
          }}
        />
      </header>
    </div>
  );
});
