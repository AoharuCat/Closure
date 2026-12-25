/**
 * 新建设定卡入口（task 08-30-asset-cards-visualization B 波 CRUD，design §5）。
 *
 * 按钮 + 8 类选择菜单（schema 序）→ 骨架卡 append 落盘 + 选中进表单。工具栏与零卡
 * 空态双入口共用（variant 切换外观；空态「手动新建」CTA 同一菜单，W0 mockup 双 CTA 拍板）。
 *
 * 自含组件：卡数据读 store（raw 直读 + createCardSkeleton/appendCard 投影——新建流
 * 显式 append，CR P19 后与 replaceCardById 分离）；i18n 自订 resolvedLocale。
 * locked（field 级 asset_cards 锁）时禁用——落盘会被 onFieldEdited 拒（locked 检查）。
 *
 * F7（2026-09-28 Fluent 2 迁移）：手搭 popover/透明背板/Escape 整体退役，换共享
 * Fluent Menu（F1 契约面——开合/焦点/Escape/外点收口全归 Fluent）；Material `add`
 * ligature → 白名单 FluentIcon。`data-setting-new-card`（触发钮）与 `data-new-card-type`
 * （菜单项）测试锚保持；菜单经 portal 挂 document.body（测试改 document 查询——
 * review/slice-A.md [D-9]）。
 */
import type { CustomCategoryDef } from '@closure/shared-contracts';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useSettingStore } from '../../shared/store/settingStore';
import {
  Button,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  controlSize,
} from '../../shared/components/fluent';
import { ASSET_CARD_TYPES, typeLabelKey, type AssetCardType } from './cardList';
import { appendCard, createCardSkeleton } from './formCardOps';

export function NewCardMenu({
  variant = 'toolbar',
  customCategories = [],
  onCreated,
}: {
  variant?: 'toolbar' | 'cta';
  customCategories?: readonly CustomCategoryDef[];
  /** W11b：建卡并选中后的宿主回调（设定页用来在窄窗单面模式翻到详情面）。 */
  onCreated?: (id: string) => void;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  const createCard = async (type: AssetCardType, customCat?: CustomCategoryDef) => {
    // 竞态安全：全经 getState 现取（菜单打开期间数据可能翻新）；骨架名走 i18n（AC7）。
    const state = useAppStore.getState();
    const rawCards = state.creativeFields.asset_cards;
    const baseSkeleton = createCardSkeleton(type, t('settingPage.action.untitled'), rawCards);
    const skeleton = customCat
      ? {
          ...baseSkeleton,
          customCategory: customCat.id,
          ...(customCat.defaultTier ? { tier: customCat.defaultTier } : {}),
        }
      : baseSkeleton;
    if (type === 'location') {
      const path = state.currentProject?.path;
      const created = await state.authorLocationCard({ kind: 'create-card', card: skeleton });
      if (!created || useAppStore.getState().currentProject?.path !== path) return;
    } else state.updateField('asset_cards', appendCard(rawCards, skeleton));
    useSettingStore.getState().selectSettingCard(skeleton.id);
    onCreated?.(skeleton.id);
  };

  // locked 读 field 级元数据（B4 同源）；锁态禁用入口。
  const locked = useAppStore((s) => s.fieldMetadata.asset_cards?.locked === true);

  const labelKey =
    variant === 'cta' ? 'settingPage.empty.ctaManual' : 'settingPage.toolbar.newCard';
  const buttonCls = variant === 'cta' ? 'setting-empty-cta' : 'setting-new-btn';

  return (
    <Menu>
      <MenuTrigger disableButtonEnhancement>
        <Button
          className={buttonCls}
          size={controlSize.compact}
          appearance={variant === 'cta' ? 'secondary' : 'primary'}
          disabled={locked}
          icon={<FluentIcon name="add" />}
          data-setting-new-card
        >
          {t(labelKey)}
        </Button>
      </MenuTrigger>
      {/* CR-5：菜单补显式可访问名（aria-label 落 role="menu" 元素 = MenuList；MenuPopover
          root 是 role="presentation"，label 落那儿会被 ARIA 忽略）。键与触发钮同源。 */}
      <MenuPopover>
        <MenuList aria-label={t(labelKey)}>
          {ASSET_CARD_TYPES.map((type) => (
            <MenuItem
              key={type}
              data-new-card-type={type}
              onClick={() => {
                void createCard(type);
              }}
            >
              {t('settingPage.action.create', { type: t(typeLabelKey(type)) })}
            </MenuItem>
          ))}
          {customCategories.length > 0 && (
            <>
              <MenuDivider />
              {customCategories.map((cat) => (
                <MenuItem
                  key={`custom:${cat.id}`}
                  data-new-card-custom-category={cat.id}
                  onClick={() => {
                    void createCard(cat.baseType, cat);
                  }}
                >
                  {t('settingPage.customCategoryUi.createFromMenu', {
                    label: cat.label,
                    baseType: t(typeLabelKey(cat.baseType)),
                  })}
                </MenuItem>
              ))}
            </>
          )}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
