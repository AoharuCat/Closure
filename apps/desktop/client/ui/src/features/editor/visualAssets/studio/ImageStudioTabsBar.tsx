import { memo, useState } from 'react';
import {
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tab,
  TabList,
  Tooltip,
} from '../../../../shared/components/fluent';
import { SafeVisualImage } from './SafeVisualImage';
import { MAX_COMPOSER_WORKSPACE_TABS, type ComposerWorkspaceTab } from './visualStudioDraftStore';

export interface ImageStudioTabsBarProps {
  projectPath: string;
  tabs: readonly ComposerWorkspaceTab[];
  activeTabId: string;
  onSwitchTab: (tabId: string) => void;
  onCreateTab: () => void;
  onCloneTab: (tabId: string) => void;
  onRenameTab: (tabId: string, title: string) => void;
  onCloseTab: (tabId: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Compact Fluent v9 Multi-Image Workspace Tabs bar:
 * Supports working on multiple images concurrently with independent prompts, tags,
 * character DNA, parameters, references, and evolution node focus.
 */
export const ImageStudioTabsBar = memo(function ImageStudioTabsBar({
  projectPath,
  tabs,
  activeTabId,
  onSwitchTab,
  onCreateTab,
  onCloneTab,
  onRenameTab,
  onCloseTab,
  t,
}: ImageStudioTabsBarProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const startRename = (tab: ComposerWorkspaceTab, index: number) => {
    setRenamingId(tab.tabId);
    setRenameValue(
      tab.title || t('imageStudio.workbench.tabs.defaultTabTitle', { index: index + 1 }),
    );
  };

  const commitRename = () => {
    if (!renamingId) return;
    onRenameTab(renamingId, renameValue);
    setRenamingId(null);
  };

  return (
    <div className="vs-image-tabs-bar" data-testid="vs-image-tabs-bar">
      <TabList
        size="small"
        appearance="subtle"
        className="vs-image-tabs-strip"
        aria-label={t('imageStudio.workbench.tabs.barLabel')}
        selectedValue={activeTabId}
        onTabSelect={(_, data) => onSwitchTab(String(data.value))}
      >
        {tabs.map((tab, index) => {
          const isActive = tab.tabId === activeTabId;
          const displayTitle =
            tab.title || t('imageStudio.workbench.tabs.defaultTabTitle', { index: index + 1 });

          return (
            <div
              key={tab.tabId}
              className={`vs-image-tab${isActive ? ' vs-image-tab--active' : ''}`}
              data-testid={`vs-image-tab-${tab.tabId}`}
              data-active={isActive ? 'true' : 'false'}
            >
              {renamingId === tab.tabId ? (
                <input
                  type="text"
                  autoFocus
                  className="vs-image-tab__rename-input"
                  aria-label={t('imageStudio.workbench.tabs.renameLabel')}
                  data-testid={`vs-image-tab-rename-input-${tab.tabId}`}
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitRename();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setRenamingId(null);
                    }
                  }}
                />
              ) : (
                <Tab
                  value={tab.tabId}
                  className="vs-image-tab__trigger"
                  onDoubleClick={() => startRename(tab, index)}
                  icon={
                    <span className="vs-image-tab__thumb" aria-hidden="true">
                      {tab.previewThumbSrc ? (
                        <SafeVisualImage
                          compact
                          src={tab.previewThumbSrc}
                          alt={displayTitle}
                          rail={tab.previewThumbRail ?? 'general'}
                          blurOverride={tab.previewThumbBlurOverride ?? 'auto'}
                          scopeKey={`tab-thumb-${projectPath}-${tab.tabId}`}
                          className="vs-evo-thumb-safe"
                          t={t}
                        />
                      ) : (
                        <FluentIcon name="image" />
                      )}
                    </span>
                  }
                >
                  <span className="vs-image-tab__title">{displayTitle}</span>
                </Tab>
              )}

              {tab.lastAiEdit && renamingId !== tab.tabId && (
                <span
                  className="vs-image-tab__ai-dot"
                  title={t('imageStudio.workbench.aiDraft.bannerPrefix', {
                    summary: tab.lastAiEdit.summary,
                  })}
                />
              )}

              <Menu>
                <MenuTrigger disableButtonEnhancement>
                  <Button
                    appearance="transparent"
                    size="small"
                    type="button"
                    className="vs-image-tab__icon-btn"
                    aria-label={t('imageStudio.workbench.tabs.tabActions')}
                    data-testid={`vs-image-tab-menu-${tab.tabId}`}
                  >
                    <FluentIcon name="more" />
                  </Button>
                </MenuTrigger>
                <MenuPopover>
                  <MenuList>
                    <MenuItem
                      icon={<FluentIcon name="edit" />}
                      onClick={() => startRename(tab, index)}
                    >
                      {t('imageStudio.workbench.tabs.rename')}
                    </MenuItem>
                    <MenuItem
                      icon={<FluentIcon name="copy" />}
                      disabled={tabs.length >= MAX_COMPOSER_WORKSPACE_TABS}
                      data-testid={`vs-image-tab-clone-${tab.tabId}`}
                      onClick={() => onCloneTab(tab.tabId)}
                    >
                      {t('imageStudio.workbench.tabs.duplicate')}
                    </MenuItem>
                    {tabs.length > 1 && (
                      <MenuItem
                        icon={<FluentIcon name="close" />}
                        onClick={() => onCloseTab(tab.tabId)}
                      >
                        {t('imageStudio.workbench.tabs.close')}
                      </MenuItem>
                    )}
                  </MenuList>
                </MenuPopover>
              </Menu>

              {tabs.length > 1 && (
                <Tooltip label={t('imageStudio.workbench.tabs.close')}>
                  <Button
                    appearance="transparent"
                    size="small"
                    type="button"
                    className="vs-image-tab__icon-btn"
                    aria-label={t('imageStudio.workbench.tabs.close')}
                    data-testid={`vs-image-tab-close-${tab.tabId}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.tabId);
                    }}
                  >
                    <FluentIcon name="close" />
                  </Button>
                </Tooltip>
              )}
            </div>
          );
        })}
      </TabList>

      <Button
        size="small"
        appearance="subtle"
        className="vs-nowrap-btn"
        icon={<FluentIcon name="add" />}
        disabled={tabs.length >= MAX_COMPOSER_WORKSPACE_TABS}
        data-testid="vs-image-tab-new-btn"
        onClick={onCreateTab}
      >
        {t('imageStudio.workbench.tabs.newCanvas')}
      </Button>
    </div>
  );
});
