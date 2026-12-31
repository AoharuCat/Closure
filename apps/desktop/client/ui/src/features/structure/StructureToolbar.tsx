import { memo } from 'react';
import {
  Badge,
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tab,
  TabList,
  controlSize,
} from '../../shared/components/fluent';
import type { StructureActiveTab } from '../../shared/store/structureStore';

export type StructureToolbarProps = {
  activeTab: StructureActiveTab;
  macroAlertCount: number;
  isSandboxShowcase: boolean;
  onSelectTab: (tab: StructureActiveTab) => void;
  onOpenMacroReview: () => void;
  onCreateScene: () => void;
  onCreateLine: () => void;
  onCreatePromise?: () => void;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
};

/**
 * Unified 44px single-row global header for StructurePage (850px safe, zero wrapping):
 *   Left:  4 Tabs (`叙事流 | 情绪与信息流 | 故事时序 | 伏笔与弧光`)
 *   Right: `全书体检 (N)` drawer trigger + `[+ 新建]` menu
 */
export const StructureToolbar = memo(function StructureToolbar({
  activeTab,
  macroAlertCount,
  isSandboxShowcase,
  onSelectTab,
  onOpenMacroReview,
  onCreateScene,
  onCreateLine,
  onCreatePromise,
  tOr,
}: StructureToolbarProps) {
  return (
    <header className="structure-v3-header" data-testid="structure-v3-header">
      <TabList
        size="small"
        className="structure-v3-header__tabs"
        selectedValue={activeTab}
        aria-label={tOr('structure.v3.tabListAria', '结构工作区视图')}
        onTabSelect={(_, data) => onSelectTab(data.value as StructureActiveTab)}
      >
        <Tab value="stream" data-structure-tab="stream">
          {tOr('structure.v3.tabStream', '叙事流')}
        </Tab>
        <Tab value="flow" data-structure-tab="flow">
          {tOr('structure.v3.tabFlow', '情绪与信息流')}
        </Tab>
        <Tab value="time" data-structure-tab="time">
          {tOr('structure.v3.tabTime', '故事时序')}
        </Tab>
        <Tab value="promises" data-structure-tab="promises">
          {tOr('structure.v3.tabPromises', '伏笔与弧光')}
        </Tab>
      </TabList>

      <div className="structure-v3-header__actions">
        <Button
          size={controlSize.compact}
          appearance={macroAlertCount > 0 ? 'secondary' : 'subtle'}
          className="structure-v3-macro-btn"
          icon={<FluentIcon name="review" width={14} height={14} />}
          data-action="open-macro-review"
          onClick={onOpenMacroReview}
        >
          <span>{tOr('structure.v3.macroReviewBtn', '全书体检')}</span>
          {macroAlertCount > 0 && (
            <Badge
              size="small"
              appearance="tint"
              color="warning"
              className="structure-v3-macro-count"
            >
              {macroAlertCount}
            </Badge>
          )}
        </Button>

        {!isSandboxShowcase && (
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <Button
                size={controlSize.compact}
                appearance="primary"
                icon={<FluentIcon name="add" width={13} height={13} />}
                data-toolbar-action="create"
              >
                {tOr('structure.v3.createBtn', '新建')}
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem data-create-kind="scene" onClick={onCreateScene}>
                  {tOr('structure.v3.createScene', '新建场次')}
                </MenuItem>
                <MenuItem data-create-kind="line" onClick={onCreateLine}>
                  {tOr('structure.v3.createLine', '新建剧情线')}
                </MenuItem>
                {onCreatePromise && (
                  <MenuItem data-create-kind="promise" onClick={onCreatePromise}>
                    {tOr('structure.v3.createPromise', '新建伏笔')}
                  </MenuItem>
                )}
              </MenuList>
            </MenuPopover>
          </Menu>
        )}
      </div>
    </header>
  );
});
