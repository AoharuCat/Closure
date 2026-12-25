/**
 * 手艺卡摘要行（E10.2b W5，Wave 15 降噪瘦身）——纯展示 + 回调上抛（mirror MaterialRow 分层）。
 *
 * 视觉层级（参照 SettingCardList.tsx 纯文字次级元信息行）：
 * - 主信息列：招式名 + 浓缩预览 + 次级纯文字元信息行（词目 · 置信度〔原值 tooltip〕 · 讲法数 · 来源材料）；
 * - 信号/分类列：仅保留 1–2 枚有决策价值的异常标（待审/驳回/讲法待复核/分歧）或核心大类标，
 *   「正常/已核」态静默不挂徽标；
 * - 标签列：点击即按标签过滤的轻量 #tag 文本按钮；
 * - 时间列：等宽更新时间。
 *
 * **键盘可达（CR-2b-29）**：整行可激活语义 = role="button" + tabIndex + Enter/Space；
 * 行内 tag 按钮是原生 button（e.target ≠ 行自身——键盘不串触发开卡）。
 */
import type { CraftCardSummary, CraftTerm } from '@closure/shared-contracts';
import { Badge, Button, Tooltip } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useCraftStore } from '../../shared/store/craftStore';
import { craftConfidenceTier, craftStatusBadgeKey } from './craftView';

/** 次级纯文字元信息分隔符（aria-hidden，参照 SettingCardList.tsx）。 */
const ROW_META_SEP = ' · ';

export interface CraftCardRowProps {
  card: CraftCardSummary;
  terms: CraftTerm[];
  /** 标签过滤态（chips 高亮在过滤内的标签）。 */
  tagFilter: string[];
  selected?: boolean;
  onOpen: () => void;
  onToggleTag: (tag: string) => void;
}

export function CraftCardRow({
  card,
  terms,
  tagFilter,
  selected = false,
  onOpen,
  onToggleTag,
}: CraftCardRowProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const materialNames = useCraftStore((s) => s.craftMaterialNames);
  const { t } = useI18n(resolvedLocale);
  const tier = craftConfidenceTier(card.confidence);
  const termName =
    card.termName ?? terms.find((x) => x.termId === card.termId)?.name ?? card.termId;
  // §7.12 来源行：多来源材料名并陈（查无名回落 id 短形——CraftQueueView 组头同款）。
  const sourceNames = card.materialIds.map((id) => materialNames[id] ?? `${id.slice(0, 8)}…`);
  const sourceText =
    sourceNames.length > 0
      ? t('craft.card.sourceMaterials', {
          names: sourceNames.join(
            ['zh-CN', 'zh-TW', 'ja-JP'].includes(resolvedLocale) ? '、' : ', ',
          ), // i18n-guard-allow: CJK ideographic comma separator (zh-CN/zh-TW/ja-JP)
        })
      : null;
  const time = (() => {
    try {
      return new Date(card.updatedAt).toLocaleString(resolvedLocale || undefined, {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return card.updatedAt;
    }
  })();

  // 「正常/已核」态静默，仅渲染有决策价值的待审 / 驳回 / 过时 / 分歧异常徽标。
  const showActionableStatus = card.status !== 'verified';
  const statusBadge = showActionableStatus ? (
    <Badge
      size="small"
      appearance="tint"
      color={card.status === 'rejected' ? 'danger' : 'warning'}
      data-craft-status={card.status}
      // §7.12 待审原因锚：驳回卡带真实理由（tooltip 承载人读面；测试锚携原值）。
      {...(card.status === 'rejected' && card.rejectReason !== null
        ? { 'data-craft-reject-reason': card.rejectReason }
        : {})}
    >
      {t(craftStatusBadgeKey(card.status))}
    </Badge>
  ) : null;
  const statusBadgeCell =
    statusBadge !== null && card.status === 'rejected' && card.rejectReason !== null ? (
      <Tooltip
        label={t('craft.card.rejectReasonShown', { reason: card.rejectReason })}
        placement="top"
      >
        {statusBadge}
      </Tooltip>
    ) : (
      statusBadge
    );

  const anomalyCount =
    (showActionableStatus ? 1 : 0) + (card.staleTeachingCount > 0 ? 1 : 0) + (card.dispute ? 1 : 0);
  // 单行仅留 1–2 枚徽标：无异常或仅 1 枚异常时展示核心大类标，>=2 枚异常时大类并入纯文字元信息行。
  const showCategoryBadge = anomalyCount <= 1;
  const categoryLabel = t(`craft.category.${card.category}`);

  return (
    <div
      className={`materials-row materials-row--craft materials-row--craft-card${selected ? ' materials-row--expanded' : ''}`}
      data-craft-card={card.cardId}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        // CR-2b-29：Enter/Space 开卡；e.target 守卫防行内 button 键盘事件串触发。
        if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="materials-cell materials-cell--name" title={card.title}>
        <span className="materials-name">{card.title}</span>
        <span className="materials-format">{card.condensed}</span>
        <span className="craft-row-meta">
          {!showCategoryBadge && (
            <>
              <span className="craft-row-meta-item">{categoryLabel}</span>
              <span className="craft-row-meta-sep" aria-hidden="true">
                {ROW_META_SEP}
              </span>
            </>
          )}
          <span className="craft-row-meta-item">{termName}</span>
          <span className="craft-row-meta-sep" aria-hidden="true">
            {ROW_META_SEP}
          </span>
          <Tooltip
            label={t('craft.confidence.tooltip', { value: card.confidence.toFixed(2) })}
            placement="top"
          >
            <span className="craft-row-meta-item" data-craft-confidence={tier}>
              {t(`craft.confidence.${tier}`)}
            </span>
          </Tooltip>
          <span className="craft-row-meta-sep" aria-hidden="true">
            {ROW_META_SEP}
          </span>
          <span className="craft-row-meta-item">
            {t('craft.card.teachingCount', { count: card.teachingCount })}
          </span>
          {sourceText !== null && (
            <>
              <span className="craft-row-meta-sep" aria-hidden="true">
                {ROW_META_SEP}
              </span>
              <span className="craft-row-meta-item" data-craft-sources={card.materialIds.length}>
                {sourceText}
              </span>
            </>
          )}
        </span>
      </div>
      <div className="materials-cell materials-cell--craftstatus">
        {statusBadgeCell}
        {card.staleTeachingCount > 0 && (
          <Tooltip
            label={t('craft.badge.staleHint', { count: card.staleTeachingCount })}
            placement="top"
          >
            <Badge size="small" appearance="tint" color="warning" data-craft-stale="true">
              {t('craft.badge.stale')}
            </Badge>
          </Tooltip>
        )}
        {card.dispute && (
          <Tooltip label={t('craft.badge.disputeHint')} placement="top">
            <Badge size="small" appearance="tint" color="danger" data-craft-dispute="true">
              {t('craft.badge.dispute')}
            </Badge>
          </Tooltip>
        )}
        {showCategoryBadge && (
          <Badge size="small" appearance="tint" color="subtle">
            {categoryLabel}
          </Badge>
        )}
      </div>
      <div className="materials-cell materials-cell--crafttags">
        {card.tags.map((tag) => (
          <Tooltip key={tag} label={t('craft.tagFilterHint')} placement="top">
            <Button
              type="button"
              size="small"
              appearance="subtle"
              className={`materials-crafttag craft-row-tag${tagFilter.includes(tag) ? ' is-active' : ''}`}
              data-craft-tag={tag}
              onClick={(e) => {
                e.stopPropagation(); // 行点击开详情，标签点击过滤——两动作不串
                onToggleTag(tag);
              }}
            >
              #{tag}
            </Button>
          </Tooltip>
        ))}
      </div>
      <div className="materials-cell materials-cell--time">{time}</div>
    </div>
  );
}
