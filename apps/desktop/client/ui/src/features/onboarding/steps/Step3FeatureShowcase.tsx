import { useState } from 'react';
import { FluentIcon, Tab, TabList, type FluentIconName } from '../../../shared/components/fluent';
import { ContentTransition } from '../../../shared/components/motion';

export type FeatureShowcaseTabId = 'writing' | 'world' | 'research' | 'studio';

interface FeatureShowcaseItem {
  id: string;
  icon: FluentIconName;
  titleKey: string;
  entryKey: string;
  descKey: string;
}

const FEATURE_TABS: ReadonlyArray<{
  id: FeatureShowcaseTabId;
  labelKey: string;
  items: readonly FeatureShowcaseItem[];
}> = [
  {
    id: 'writing',
    labelKey: 'guide.v3.step3.tabs.writing',
    items: [
      {
        id: 'writing_1',
        icon: 'documentText',
        titleKey: 'guide.v3.step3.cards.writing_1.title',
        entryKey: 'guide.v3.step3.cards.writing_1.entry',
        descKey: 'guide.v3.step3.cards.writing_1.desc',
      },
      {
        id: 'writing_2',
        icon: 'chat',
        titleKey: 'guide.v3.step3.cards.writing_2.title',
        entryKey: 'guide.v3.step3.cards.writing_2.entry',
        descKey: 'guide.v3.step3.cards.writing_2.desc',
      },
      {
        id: 'writing_3',
        icon: 'review',
        titleKey: 'guide.v3.step3.cards.writing_3.title',
        entryKey: 'guide.v3.step3.cards.writing_3.entry',
        descKey: 'guide.v3.step3.cards.writing_3.desc',
      },
      {
        id: 'writing_4',
        icon: 'library',
        titleKey: 'guide.v3.step3.cards.writing_4.title',
        entryKey: 'guide.v3.step3.cards.writing_4.entry',
        descKey: 'guide.v3.step3.cards.writing_4.desc',
      },
    ],
  },
  {
    id: 'world',
    labelKey: 'guide.v3.step3.tabs.world',
    items: [
      {
        id: 'world_1',
        icon: 'table',
        titleKey: 'guide.v3.step3.cards.world_1.title',
        entryKey: 'guide.v3.step3.cards.world_1.entry',
        descKey: 'guide.v3.step3.cards.world_1.desc',
      },
      {
        id: 'world_2',
        icon: 'people',
        titleKey: 'guide.v3.step3.cards.world_2.title',
        entryKey: 'guide.v3.step3.cards.world_2.entry',
        descKey: 'guide.v3.step3.cards.world_2.desc',
      },
      {
        id: 'world_3',
        icon: 'branch',
        titleKey: 'guide.v3.step3.cards.world_3.title',
        entryKey: 'guide.v3.step3.cards.world_3.entry',
        descKey: 'guide.v3.step3.cards.world_3.desc',
      },
      {
        id: 'world_4',
        icon: 'book',
        titleKey: 'guide.v3.step3.cards.world_4.title',
        entryKey: 'guide.v3.step3.cards.world_4.entry',
        descKey: 'guide.v3.step3.cards.world_4.desc',
      },
    ],
  },
  {
    id: 'research',
    labelKey: 'guide.v3.step3.tabs.research',
    items: [
      {
        id: 'research_1',
        icon: 'folder',
        titleKey: 'guide.v3.step3.cards.research_1.title',
        entryKey: 'guide.v3.step3.cards.research_1.entry',
        descKey: 'guide.v3.step3.cards.research_1.desc',
      },
      {
        id: 'research_2',
        icon: 'sparkle',
        titleKey: 'guide.v3.step3.cards.research_2.title',
        entryKey: 'guide.v3.step3.cards.research_2.entry',
        descKey: 'guide.v3.step3.cards.research_2.desc',
      },
      {
        id: 'research_3',
        icon: 'search',
        titleKey: 'guide.v3.step3.cards.research_3.title',
        entryKey: 'guide.v3.step3.cards.research_3.entry',
        descKey: 'guide.v3.step3.cards.research_3.desc',
      },
      {
        id: 'research_4',
        icon: 'settings',
        titleKey: 'guide.v3.step3.cards.research_4.title',
        entryKey: 'guide.v3.step3.cards.research_4.entry',
        descKey: 'guide.v3.step3.cards.research_4.desc',
      },
    ],
  },
  {
    id: 'studio',
    labelKey: 'guide.v3.step3.tabs.studio',
    items: [
      {
        id: 'studio_1',
        icon: 'image',
        titleKey: 'guide.v3.step3.cards.studio_1.title',
        entryKey: 'guide.v3.step3.cards.studio_1.entry',
        descKey: 'guide.v3.step3.cards.studio_1.desc',
      },
      {
        id: 'studio_2',
        icon: 'download',
        titleKey: 'guide.v3.step3.cards.studio_2.title',
        entryKey: 'guide.v3.step3.cards.studio_2.entry',
        descKey: 'guide.v3.step3.cards.studio_2.desc',
      },
      {
        id: 'studio_3',
        icon: 'history',
        titleKey: 'guide.v3.step3.cards.studio_3.title',
        entryKey: 'guide.v3.step3.cards.studio_3.entry',
        descKey: 'guide.v3.step3.cards.studio_3.desc',
      },
      {
        id: 'studio_4',
        icon: 'shield',
        titleKey: 'guide.v3.step3.cards.studio_4.title',
        entryKey: 'guide.v3.step3.cards.studio_4.entry',
        descKey: 'guide.v3.step3.cards.studio_4.desc',
      },
    ],
  },
];

export interface Step3FeatureShowcaseProps {
  t: (key: string, params?: Record<string, string | number>) => string;
  mode: 'full' | 'whats-new';
}

/**
 * Replace engineering/algorithmic jargon from legacy guide copy with natural
 * creative-writing Chinese without touching shared/i18n/ YAML (M-P2-19).
 */
function humanizeFeatureCopy(text: string): string {
  return text
    .replace(/^[\u{2728}\u{1F3AF}\u{1F680}\u{1F4A1}\u{2727}\u{2726}\u{21BA}]\s*/gu, '')
    .replace(/\s*k-1\s*防剧透抽屉/g, '前文防剧透参考栏')
    .replace(/\(k-1\)\s*防剧透/g, '前文防剧透')
    .replace(/\bk-1\b/g, '前文基线')
    .replace(/词级保义润色与三层反套话掩码/g, '保原意润色与防 AI 腔改稿')
    .replace(/词级保义润色/g, '保原意润色')
    .replace(/三层反套话掩码/g, '防 AI 腔改稿')
    .replace(/7\s*桶影响分析/g, '删除前自动检查关联引用')
    .replace(/向量\s*\/\s*重排\s*\/\s*4B/g, '本地检索与辅助模型');
}

export function Step3FeatureShowcase({ t, mode }: Step3FeatureShowcaseProps) {
  const [activeTab, setActiveTab] = useState<FeatureShowcaseTabId>('writing');
  const currentGroup = FEATURE_TABS.find((tab) => tab.id === activeTab) ?? FEATURE_TABS[0];

  return (
    <div
      className="closure-onb-step closure-onb-step--showcase"
      data-onboarding-step={mode === 'whats-new' ? 'whats-new' : '3'}
    >
      <header className="closure-onb-step__header">
        <h2 className="closure-onb-step__title">
          {humanizeFeatureCopy(
            t(mode === 'whats-new' ? 'guide.v3.step3.whatsNewTitle' : 'guide.v3.step3.title'),
          )}
        </h2>
        {mode === 'whats-new' ? (
          <div
            className="closure-onb-preserved-banner"
            data-testid="onboarding-whats-new-preserved"
          >
            <FluentIcon name="check" className="closure-onb-preserved-banner__icon" />
            <span>{humanizeFeatureCopy(t('guide.v3.step3.whatsNewPreservedBanner'))}</span>
          </div>
        ) : (
          <p className="closure-onb-step__subtitle">
            {humanizeFeatureCopy(t('guide.v3.step3.subtitle'))}
          </p>
        )}
      </header>

      <TabList
        size="small"
        appearance="subtle"
        className="closure-onb-showcase-tabs"
        selectedValue={activeTab}
        onTabSelect={(_, data) => {
          setActiveTab(data.value as FeatureShowcaseTabId);
        }}
      >
        {FEATURE_TABS.map((tab) => (
          <Tab key={tab.id} value={tab.id} data-showcase-tab-trigger={tab.id}>
            {t(tab.labelKey)}
          </Tab>
        ))}
      </TabList>

      <ContentTransition transitionKey={activeTab}>
        <div
          className="closure-onb-showcase-list"
          role="tabpanel"
          data-showcase-tab={currentGroup.id}
        >
          {currentGroup.items.map((item) => (
            <article key={item.id} className="closure-onb-feature-row" data-feature-card={item.id}>
              <div className="closure-onb-feature-row__top">
                <span className="closure-onb-feature-row__title-wrap">
                  <FluentIcon name={item.icon} className="closure-onb-feature-row__icon" />
                  <h3 className="closure-onb-feature-row__title">
                    {humanizeFeatureCopy(t(item.titleKey))}
                  </h3>
                </span>
                <span className="closure-onb-feature-row__entry">
                  {humanizeFeatureCopy(t(item.entryKey))}
                </span>
              </div>
              <p className="closure-onb-feature-row__desc">
                {humanizeFeatureCopy(t(item.descKey))}
              </p>
            </article>
          ))}
        </div>
      </ContentTransition>

      <p className="closure-onb-optional-hint">
        {humanizeFeatureCopy(t('guide.v3.step3.optionalHint'))}
      </p>
    </div>
  );
}
