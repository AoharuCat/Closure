/**
 * 「设定」页左列卡列表（A1 波）：类型过滤 chips（计数）+ 按 type 分组的卡行。
 * 行 = name + 一行次级文字「层级 · 状态 · 摘要」（W11b；此前为 tier/status 徽标 + 逐行
 * 「默认」角标 + 摘要第二行）。
 * 纯受控组件（props 传入零 store 直连——InsightCard 受控壳先例）；数据/过滤派生在
 * SettingPage（cardList.ts 纯函数），本组件只渲染。
 *
 * F7（2026-09-28 Fluent 2 迁移，review/slice-A.md [D-7]/[D-16]；CR 修复波）：
 * - 类型过滤 chips 换 Fluent `ToggleButton`（aria-pressed/键盘/焦点环归 Fluent）；
 *   pill 圆角经 `.setting-chips .setting-chip` 后代选择器保持（压过 Griffel 单类）。
 * - 行内加 sr-only 类型名：组头是唯一类型语境，折叠/读屏下面条行仍可自明（§7.10
 *   「行 = 姓名名称/类型/摘要/状态」——类型进行的可达名）。
 * - 无匹配态（B6）加「清除搜索与筛选」显式恢复动作（§9 搜索无结果契约）——回调
 *   props 注入（清组件态 search + store filter 归宿主 SettingPage）。CR-3：钮迁共享
 *   Fluent Button size=small（原生钮字号低于 §5.2 12px 地板；chrome 归 Griffel）。
 * - CR-8（§9「搜索无结果须表达当前范围」）：无匹配文案插值当前搜索词与当前分类，
 *   不再靠相邻控件推断范围。
 */
import { useMemo, useRef } from 'react';
import { LocationRegular } from '@fluentui/react-icons';
import { resolveCustomCategoryDef, type CardSchemaSpec } from '@closure/shared-contracts';
import { summarizeActivationGatesPlain } from '@closure/shared-contracts/renderer';
import {
  ASSET_CARD_TYPES,
  cardLockInfo,
  cardStatus,
  cardSummary,
  cardTier,
  typeLabelKey,
  type AssetCardRow,
  type SettingCardGroup,
  type CardGroupKey,
} from './cardList';
import { Button, ToggleButton, makeStyles } from '../../shared/components/fluent';
import { PanelBody, PanelEmpty, PanelRow, PanelToolbar } from '../../shared/components/panel';
import { AnimatedMetric } from '../../shared/components/motion';
import { DEFAULT_VIRTUAL_THRESHOLD, VirtualList } from '../../shared/components/VirtualList';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import type { SettingTypeFilter } from '../../shared/store/settingStore';
import { SettingFluentIcon } from './settingIcons';
import { SettingGateBadge } from './SettingGateBadge';

const useAtlasPinStyles = makeStyles({
  pinBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '12px',
    height: '12px',
    flexShrink: 0,
    opacity: 0.55,
    color: 'var(--on-surface-variant)',
  },
  pinIcon: {
    width: '12px',
    height: '12px',
    fontSize: '12px',
  },
});

/** i18n 译者面（useI18n.t 的结构类型——子组件 prop 传递用，WorldStatePanel 同款）。 */
type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** 次级文字的装饰分隔（aria-hidden，非文案——不走 i18n）。 */
const ROW_META_SEP = ' · ';

/**
 * W11b 行次级文字（design §16.4「徽标合并为一行次级文字」）：「核心 · 草稿 · 摘要…」，
 * 走 PanelRow description 槽（12px、单行省略）。tier 未标显结构默认值，**不再逐行挂
 * 「默认」角标**——默认与否只在详情卡头的层级分段里表达。`.setting-badge--tier` /
 * `.setting-badge--status` 类名保留作测试锚（视觉已是纯文字，不再是徽标）。
 */
function CardRowMeta({ card, t }: { card: AssetCardRow; t: Translate }) {
  const { tier } = cardTier(card);
  const status = cardStatus(card);
  const summary = cardSummary(card);
  return (
    <span className="setting-cardrow-meta">
      <span className={`setting-badge--tier setting-badge--tier-${tier}`}>
        {t(`settingPage.tier.${tier}`)}
      </span>
      <span className="setting-cardrow-sep" aria-hidden="true">
        {ROW_META_SEP}
      </span>
      <span className={`setting-badge--status setting-badge--status-${status}`}>
        {t(`settingPage.status.${status}`)}
      </span>
      {summary !== null && (
        <>
          <span className="setting-cardrow-sep" aria-hidden="true">
            {ROW_META_SEP}
          </span>
          <span className="setting-cardrow-summary">{summary}</span>
        </>
      )}
    </span>
  );
}

export function SettingCardList({
  rows,
  filter,
  groups,
  counts,
  selectedId,
  search,
  cardSchema = null,
  onSelect,
  onFilter,
  onClearFilters,
  t,
}: {
  rows: readonly AssetCardRow[];
  filter: SettingTypeFilter;
  groups: readonly SettingCardGroup[];
  counts: Map<CardGroupKey, number>;
  selectedId: string | null;
  /** 当前搜索词（宿主组件态透传）——CR-8 无匹配文案回显范围用。 */
  search: string;
  /** Wave 7 M4：项目级自定义类别与字段规格（用于在行徽标中回显自定义子分类名称）。 */
  cardSchema?: CardSchemaSpec | null;
  onSelect: (id: string) => void;
  onFilter: (filter: SettingTypeFilter) => void;
  /** 无匹配恢复动作（§9）：清搜索词（宿主组件态）+ 类型过滤归 'all'（store）。 */
  onClearFilters: () => void;
  t: Translate;
}) {
  const listBodyRef = useRef<HTMLDivElement | null>(null);
  const atlasPinStyles = useAtlasPinStyles();
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const mappedLocationIds = useMemo(() => {
    const ids = new Set<string>();
    if (!atlasSnapshot?.hasAtlas) return ids;
    for (const binding of atlasSnapshot.locationBindings) {
      if (typeof binding.locationId === 'string' && binding.locationId.length > 0) {
        ids.add(binding.locationId);
      }
    }
    return ids;
  }, [atlasSnapshot]);

  // chips = 全部 + 有卡的 8 类（schema 序）+ 其他（有未知/越界 type 卡才出现）。
  const chips: Array<{ key: SettingTypeFilter; labelKey: string; count: number }> = [
    { key: 'all', labelKey: 'settingPage.filter.all', count: rows.length },
    ...ASSET_CARD_TYPES.filter((type) => (counts.get(type) ?? 0) > 0).map((type) => ({
      key: type as SettingTypeFilter,
      labelKey: typeLabelKey(type),
      count: counts.get(type) ?? 0,
    })),
  ];
  if ((counts.get('other') ?? 0) > 0) {
    chips.push({ key: 'other', labelKey: typeLabelKey('other'), count: counts.get('other') ?? 0 });
  }

  // CR-8 无匹配范围回显（§9）：插值当前搜索词与当前分类——四象限各走一条文案键，
  // 双空兜底泛化文案（此时不可能出现：零卡走宿主 EmptyState 不进本组件）。
  const query = search.trim();
  const typeLabel = filter === 'all' ? null : t(typeLabelKey(filter));
  const noMatchText =
    query !== '' && typeLabel !== null
      ? t('settingPage.filter.noMatchBoth', { query, type: typeLabel })
      : query !== ''
        ? t('settingPage.filter.noMatchQuery', { query })
        : typeLabel !== null
          ? t('settingPage.filter.noMatchFilter', { type: typeLabel })
          : t('settingPage.filter.noMatch');

  type FlatSettingRow =
    | { kind: 'head'; key: string; group: SettingCardGroup }
    | { kind: 'card'; key: string; group: SettingCardGroup; card: AssetCardRow };

  const totalCardsInGroups = useMemo(
    () => groups.reduce((acc, g) => acc + g.cards.length, 0),
    [groups],
  );
  const flatRows = useMemo<FlatSettingRow[]>(() => {
    if (totalCardsInGroups < DEFAULT_VIRTUAL_THRESHOLD) return [];
    const out: FlatSettingRow[] = [];
    for (const group of groups) {
      out.push({ kind: 'head', key: `head:${group.key}`, group });
      for (const card of group.cards) {
        out.push({ kind: 'card', key: `card:${card.id}`, group, card });
      }
    }
    return out;
  }, [groups, totalCardsInGroups]);

  const renderGroupHead = (group: SettingCardGroup) => (
    <div className="setting-group-head-row">
      <h3 className="setting-group-head">
        {t(typeLabelKey(group.key))}
        <AnimatedMetric value={group.cards.length} className="setting-group-count" />
      </h3>
    </div>
  );

  const renderCardRow = (group: SettingCardGroup, card: AssetCardRow) => {
    const lockInfo = cardLockInfo(card);
    const rawCustomCat =
      typeof (card.raw as { customCategory?: unknown }).customCategory === 'string' &&
      (card.raw as { customCategory: string }).customCategory.trim().length > 0
        ? (card.raw as { customCategory: string }).customCategory.trim()
        : null;
    const customCatLabel = rawCustomCat
      ? (resolveCustomCategoryDef(cardSchema, {
          type: card.type,
          customCategory: rawCustomCat,
        })?.label ?? rawCustomCat)
      : null;
    const rawCharTier =
      card.type === 'character' &&
      typeof (card.raw as { characterTier?: unknown }).characterTier === 'string' &&
      ['S', 'A', 'B', 'C'].includes((card.raw as { characterTier: string }).characterTier)
        ? (card.raw as { characterTier: 'S' | 'A' | 'B' | 'C' }).characterTier
        : null;
    const isAtlasMappedLocation = card.type === 'location' && mappedLocationIds.has(card.id);
    const hasActivationGates = summarizeActivationGatesPlain(card.raw).hasGates;
    const tOr = (key: string, fallback: string, vars?: Record<string, string | number>) => {
      const val = t(key, vars);
      return val === key
        ? fallback.replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? `{${k}}`))
        : val;
    };
    const hasBadges =
      lockInfo.locked ||
      customCatLabel !== null ||
      rawCharTier !== null ||
      isAtlasMappedLocation ||
      hasActivationGates;

    return (
      <PanelRow
        key={card.id}
        as="button"
        className={`setting-cardrow${selectedId === card.id ? ' is-selected' : ''}`}
        selected={selectedId === card.id}
        aria-current={selectedId === card.id ? 'true' : undefined}
        data-setting-card-id={card.id}
        onClick={() => onSelect(card.id)}
        description={<CardRowMeta card={card} t={t} />}
        meta={
          hasBadges ? (
            <span className="setting-cardrow-badges">
              {isAtlasMappedLocation && (
                <span
                  className={`setting-cardrow-atlas-pin ${atlasPinStyles.pinBadge}`}
                  data-setting-card-atlas-mapped="true"
                  title={t('settingPage.atlasMini.mappedRowHint')}
                  aria-label={t('settingPage.atlasMini.mappedRowHint')}
                >
                  <LocationRegular className={atlasPinStyles.pinIcon} aria-hidden="true" />
                </span>
              )}
              {hasActivationGates && (
                <SettingGateBadge target={card.raw} variant="compact" tOr={tOr} />
              )}
              {rawCharTier !== null && (
                <span
                  className={`setting-cardrow-char-tier is-tier-${rawCharTier}`}
                  data-setting-card-char-tier={rawCharTier}
                >
                  {t(`settingPage.characterTier.short${rawCharTier}`)}
                </span>
              )}
              {customCatLabel !== null && rawCustomCat !== null && (
                <span
                  className="setting-cardrow-custom-cat"
                  data-setting-card-custom-category={rawCustomCat}
                >
                  {customCatLabel}
                </span>
              )}
              {lockInfo.locked && (
                <span
                  className={`setting-cardrow-lock is-${lockInfo.lockScope ?? 'core_identity'}`}
                  data-setting-card-locked={lockInfo.lockScope ?? 'core_identity'}
                  title={t(
                    lockInfo.lockScope === 'full_card'
                      ? 'settingLocksTimeline.lock.fullCardHint'
                      : 'settingLocksTimeline.lock.coreIdentityHint',
                  )}
                >
                  <SettingFluentIcon name="lock" filled className="setting-cardrow-lock-icon" />
                  <span className="setting-cardrow-lock-label">
                    {t(
                      lockInfo.lockScope === 'full_card'
                        ? 'settingLocksTimeline.lock.rowBadgeFull'
                        : 'settingLocksTimeline.lock.rowBadgeCore',
                    )}
                  </span>
                </span>
              )}
            </span>
          ) : undefined
        }
      >
        <span className="setting-sr-only">{t(typeLabelKey(group.key))}</span>
        <span className="setting-cardrow-name" title={card.name}>
          {card.name}
        </span>
      </PanelRow>
    );
  };

  return (
    <div className="setting-list">
      {/* W7a：类型过滤条 = PanelToolbar（可换行）；行 = PanelRow 双行；滚动面 = PanelBody。 */}
      <PanelToolbar className="setting-chips" role="group">
        {chips.map((chip) => (
          <ToggleButton
            key={chip.key}
            size="small"
            className={`setting-chip${filter === chip.key ? ' is-on' : ''}`}
            checked={filter === chip.key}
            data-setting-filter={chip.key}
            onClick={() => onFilter(chip.key)}
          >
            {t(chip.labelKey)}
            <span className="setting-chip-count">{chip.count}</span>
          </ToggleButton>
        ))}
      </PanelToolbar>
      <PanelBody
        ref={listBodyRef}
        flush
        className="setting-groups"
        stateKey={groups.length === 0 ? 'empty' : `list:${filter}`}
      >
        {groups.length === 0 && (
          // 过滤/搜索无匹配（B6）：rows 非空但当前组合筛出零行——显提示 + 显式恢复
          // 动作（F7 §9：搜索无结果须有清除筛选路径），不静默空白。
          // CR-8：文案插值当前搜索词/分类（§9「必须表达当前搜索/筛选范围」）。
          // W7a：过滤后为空 = 非真空态 → 共享 PanelEmpty（decorated={false}），恢复动作原钮放 actions 槽。
          <PanelEmpty
            className="setting-list-empty"
            data-setting-no-match
            iconName="search"
            decorated={false}
            title={noMatchText}
            actions={
              // CR-3：Fluent Button size=small（原生钮字号低于 12px 地板）；类名留作
              // 语义/自动化锚（chrome 归 Griffel，setting-new-btn 同口径备案）。
              <Button
                size="small"
                className="setting-clear-filters"
                data-setting-clear-filters
                onClick={onClearFilters}
              >
                {t('settingPage.filter.clear')}
              </Button>
            }
          />
        )}
        {totalCardsInGroups >= DEFAULT_VIRTUAL_THRESHOLD ? (
          <VirtualList
            as="none"
            items={flatRows}
            scrollElementRef={listBodyRef}
            estimateSize={(i) => (flatRows[i]?.kind === 'head' ? 32 : 54)}
            overscan={8}
            threshold={DEFAULT_VIRTUAL_THRESHOLD}
            getItemKey={(row) => row.key}
            renderItem={(row) =>
              row.kind === 'head' ? (
                <div key={row.key} className="setting-group" data-setting-group={row.group.key}>
                  {renderGroupHead(row.group)}
                </div>
              ) : (
                renderCardRow(row.group, row.card)
              )
            }
          />
        ) : (
          groups.map((group) => (
            <section key={group.key} className="setting-group" data-setting-group={group.key}>
              {renderGroupHead(group)}
              {group.cards.map((card) => renderCardRow(group, card))}
            </section>
          ))
        )}
      </PanelBody>
    </div>
  );
}
