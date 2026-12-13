/**
 * 「设定」页零卡空态（A1 波；B 波接 CRUD）：居中「还没有任何设定卡」+ 双 CTA——「找 AI
 * 建」（打开工作台/Agent 面板，TimelineEmptyState 先例通道）/「手动新建」（B 波：NewCardMenu
 * 8 类选择菜单，与工具栏同入口）。零卡含旧项目无 asset_cards 键（Array.isArray 守卫天然
 * 给出，design §6/AC8）。零 fabrication（落地公理）：不渲染骨架行/假卡。
 *
 * F7（2026-09-28 Fluent 2 迁移）：CTA 换 Fluent Button（primary + bot 图标——与 F6
 * TimelineEmptyState 空态同款语义）；Material menu_book/smart_toy ligature → 白名单
 * book/bot。
 */
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { PanelEmpty } from '../../shared/components/panel';
import { NewCardMenu } from './NewCardMenu';

export function SettingEmptyState({ onCreated }: { onCreated?: (id: string) => void } = {}) {
  const { resolvedLocale, setAgentPanelOpen } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      setAgentPanelOpen: s.setAgentPanelOpen,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  return (
    // W7a：共享 PanelEmpty（零卡 = 真正的空库，保留星芒线稿）；两个 CTA 原钮放 actions 槽
    //（NewCardMenu 是菜单触发器，不能折成 primaryAction 对象）。
    <PanelEmpty
      className="setting-empty"
      iconName="book"
      title={t('settingPage.empty.title')}
      actions={
        <>
          <Button
            appearance="primary"
            size="small"
            className="setting-empty-cta"
            icon={<FluentIcon name="bot" />}
            onClick={() => setAgentPanelOpen(true)}
          >
            {t('settingPage.empty.ctaAi')}
          </Button>
          <NewCardMenu variant="cta" onCreated={onCreated} />
        </>
      }
    />
  );
}
