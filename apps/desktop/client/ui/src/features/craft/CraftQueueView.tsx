/**
 * 待阅队列视图（E10.2b W5，design §3 视图 1——mockup 定稿）。
 *
 * 结构：批量蒸馏入口（CR-2b-20——R9 批量队列的 UI 生产者：distill-status 清单驱动的
 * 「未蒸馏/蒸馏失败」材料一键入队；无可蒸馏材料置灰 + tooltip 诚实说明）/ 并排待决
 * （merge review pending——「有重复候选排前」的具象化：待决并排任务置顶呈现，点击进
 * 并排对比视图）/ 按材料分批卡组（组头 = 材料名 + 卡数 + 运行中相位徽章；组内低置信/
 * 分歧排前——排序单源 craftView.craftQueueCards）。
 *
 * 过滤（materialId + tags OR）作用于并排任务与卡组两段（材料页 N 卡跳转落点）。
 * 卡行/审阅行键盘可达（CR-2b-29——role="button" + tabIndex + Enter/Space）。
 */
import type {
  CraftCardSummary,
  CraftDistillProgressEvent,
  CraftMergeReview,
  CraftTerm,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { PanelEmpty } from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  craftConfidenceTier,
  craftPhaseLabelKey,
  filterCraftCards,
  filterCraftMergeReviews,
  formatElapsedMs,
  groupCraftCardsByMaterial,
  craftQueueCards,
  termDisplay,
} from './craftView';
import { CraftCardRow } from './CraftCardRow';

export interface CraftQueueViewProps {
  cards: CraftCardSummary[];
  mergeReviews: CraftMergeReview[];
  terms: CraftTerm[];
  materialNames: Record<string, string>;
  progress: Record<string, CraftDistillProgressEvent>;
  tagFilter: string[];
  materialFilter: string | null;
  searchQuery?: string;
  selectedCardId?: string | null;
  selectedReviewId?: string | null;
  onOpenCard: (cardId: string) => void;
  onOpenReview: (reviewId: string) => void;
  onToggleTag: (tag: string) => void;
  /** 批量蒸馏目标清单（CR-2b-20——未蒸馏/蒸馏失败且材料就绪；空 = 按钮置灰）。 */
  batchTargets: string[];
  /**
   * 池真实装载旗（F8 §7.12——队列空态判据之一）：true = 材料池已装载；false = 未装载或
   * 读取失败。
   */
  batchPoolKnown: boolean;
  /**
   * 清单装载完备旗（F8 CR-2——done 空态完整性门之二）：卡清单 + 蒸馏台账都已装载。
   * 台账未装载时 batchTargets 会把全部池材料误计为「未蒸馏」——此处未就绪一律呈未知，
   * 不假称已处理完/有 N 份可蒸馏。
   */
  batchListsKnown: boolean;
  /** 运行中/排队蒸馏条目数（F8 CR-2——>0 时不呈「已处理完」，与运行条同屏矛盾）。 */
  distillRunningCount: number;
}

export function CraftQueueView({
  cards,
  mergeReviews,
  terms,
  materialNames,
  progress,
  tagFilter,
  materialFilter,
  searchQuery = '',
  selectedCardId = null,
  selectedReviewId = null,
  onOpenCard,
  onOpenReview,
  onToggleTag,
  batchTargets,
  batchPoolKnown,
  batchListsKnown,
  distillRunningCount,
}: CraftQueueViewProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const filter = {
    tags: tagFilter,
    materialId: materialFilter ?? undefined,
    query: searchQuery,
  };
  const pendingReviews = filterCraftMergeReviews(mergeReviews, filter);
  const queueCards = craftQueueCards(filterCraftCards(cards, filter), mergeReviews);
  const groups = groupCraftCardsByMaterial(queueCards);

  const materialLabel = (materialId: string | null): string => {
    if (materialId === null) return t('craft.queue.unlinkedMaterial');
    return materialNames[materialId] ?? `${materialId.slice(0, 8)}…`;
  };

  // F8 CR-7：池/清单未就绪时批量头不呈「0 份待蒸馏 + 无可蒸馏」矛盾态——计数未知表述 +
  // 主动作钮在页面 PanelHeader 统一承接。
  const batchKnown = batchPoolKnown && batchListsKnown;
  // F8 CR-2：空态 kind 完整门——「已处理完」须池/清单就绪 + 无目标 + 无运行中蒸馏；
  // 运行中显 running（与同屏运行条一致），未就绪显 unknown。
  const emptyKind = !batchKnown
    ? 'unknown'
    : batchTargets.length > 0
      ? 'with-targets'
      : distillRunningCount > 0
        ? 'running'
        : 'done';

  const runningBadge = (materialId: string | null) => {
    if (materialId === null) return null;
    const live = progress[materialId];
    if (live === undefined || (live.status !== 'running' && live.status !== 'pending')) return null;
    if (live.status === 'pending') {
      return (
        <span className="materials-badge materials-badge--amber" data-craft-distill-phase="pending">
          {t('craft.distill.pendingBadge')}
        </span>
      );
    }
    return (
      <Tooltip
        label={t('craft.distill.runningTooltip', {
          phase: t(craftPhaseLabelKey(live.phase ?? 'extracting')),
          elapsed: formatElapsedMs(live.elapsedMs),
        })}
        placement="top"
      >
        <span
          className="materials-badge materials-badge--amber"
          data-craft-distill-phase={live.phase ?? ''}
        >
          {t(craftPhaseLabelKey(live.phase ?? 'extracting'))}·{formatElapsedMs(live.elapsedMs)}
        </span>
      </Tooltip>
    );
  };

  return (
    <div className="materials-listwrap">
      {/* 批量蒸馏状态摘要（主触发钮已统合到页面 PanelHeader，此处保留池计数状态芯片）。 */}
      <div className="craft-grouphead" data-craft-batch="true">
        <FluentIcon name="dataUsage" className="craft-grouphead-icon" />
        <span className="craft-grouphead-name">{t('craft.distill.batchHead')}</span>
        {batchKnown ? (
          <span
            className="materials-chip materials-chip--muted"
            data-craft-batch-count={batchTargets.length}
          >
            {t('craft.distill.batchCount', { count: batchTargets.length })}
          </span>
        ) : (
          <span
            className="materials-chip materials-chip--muted"
            data-craft-batch-count-unknown="true"
          >
            {t('craft.distill.batchCountUnknown')}
          </span>
        )}
      </div>

      {/* 并排待决（重复候选——中档去重人审任务置顶）。 */}
      {pendingReviews.length > 0 && (
        <div className="craft-grouphead" data-craft-review-count={pendingReviews.length}>
          <FluentIcon name="link" className="craft-grouphead-icon" />
          <span className="craft-grouphead-name">
            {t('craft.merge.pendingTitle', { count: pendingReviews.length })}
          </span>
        </div>
      )}
      {pendingReviews.length > 0 && (
        <div className="materials-list craft-grouplist">
          {pendingReviews.map((review) => {
            const tier = craftConfidenceTier(review.newClaim.confidence);
            return (
              <div
                key={review.reviewId}
                className={`materials-row materials-row--craft${selectedReviewId === review.reviewId ? ' materials-row--expanded' : ''}`}
                data-craft-review={review.reviewId}
                role="button"
                tabIndex={0}
                onClick={() => onOpenReview(review.reviewId)}
                onKeyDown={(e) => {
                  // CR-2b-29：Enter/Space 开并排对比；e.target 守卫防行内按钮键盘事件串触发。
                  if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                    e.preventDefault();
                    onOpenReview(review.reviewId);
                  }
                }}
              >
                <div className="materials-cell materials-cell--name">
                  <span className="materials-name">{t('craft.merge.rowTitle')}</span>
                  <span className="materials-format">{review.newClaim.claim.condensed}</span>
                </div>
                <div className="materials-cell materials-cell--craftstatus">
                  <span className="materials-badge materials-badge--amber">
                    {t('craft.badge.mergeCandidate')}
                  </span>
                </div>
                <div className="materials-cell materials-cell--craftmeta">
                  <Tooltip
                    label={t('craft.confidence.tooltip', {
                      value: review.newClaim.confidence.toFixed(2),
                    })}
                    placement="top"
                  >
                    <span className="materials-chip" data-craft-confidence={tier}>
                      {t(`craft.confidence.${tier}`)}
                    </span>
                  </Tooltip>
                  <span className="materials-chip materials-chip--muted">
                    {t(`craft.category.${review.newClaim.category}`)}
                  </span>
                  <span className="materials-chip materials-chip--tier">
                    {termDisplay(review.newClaim.termId, terms)}
                  </span>
                </div>
                <div className="materials-cell materials-cell--craftmeta">
                  {/* 相似度保留原值（纯代码测量——非 LLM 自报置信，design §3 修订注记）。 */}
                  <Tooltip label={t('craft.merge.similarityHint')} placement="top">
                    <span
                      className="materials-chip"
                      data-craft-similarity={review.similarity.toFixed(2)}
                    >
                      {t('craft.merge.similarity', { value: review.similarity.toFixed(2) })}
                    </span>
                  </Tooltip>
                </div>
                <div className="materials-cell materials-cell--crafttags">
                  {review.newClaim.tags.map((tag) => (
                    <span key={tag} className="materials-chip">
                      #{tag}
                    </span>
                  ))}
                </div>
                <div className="materials-cell materials-cell--time">
                  {materialLabel(review.newClaim.materialId)}
                </div>
                <div className="materials-cell materials-cell--actions" />
              </div>
            );
          })}
        </div>
      )}

      {/* 按材料分批卡组（组序 = 首个最高优先级卡的出现序——craftQueueCards 单源）。 */}
      {groups.map((group) => (
        <div key={group.materialId ?? '__unlinked__'}>
          <div className="craft-grouphead" data-craft-group-material={group.materialId ?? ''}>
            <FluentIcon name="document" className="craft-grouphead-icon" />
            <span className="craft-grouphead-name" title={group.materialId ?? undefined}>
              {materialLabel(group.materialId)}
            </span>
            <span className="materials-chip materials-chip--muted">
              {t('craft.queue.groupCount', { count: group.cards.length })}
            </span>
            {runningBadge(group.materialId)}
          </div>
          <div className="materials-list craft-grouplist">
            {group.cards.map((card) => (
              <CraftCardRow
                key={`${group.materialId ?? 'un'}:${card.cardId}`}
                card={card}
                terms={terms}
                tagFilter={tagFilter}
                selected={selectedCardId === card.cardId}
                onOpen={() => onOpenCard(card.cardId)}
                onToggleTag={onToggleTag}
              />
            ))}
          </div>
        </div>
      ))}

      {/* F8 队列空态四态（§7.12——按真实数据派生，不假称处理完）：
          池/清单未知（未装载/读取失败）→ 呈未知 + 刷新路径；池已知且有待蒸馏材料 → 解释
          「材料 → 蒸馏 → 待阅」下一步；蒸馏进行中 → 如实呈进行中（不与运行条矛盾地宣称
          「已处理完」）；全就绪且无待审无并排无可蒸馏无运行 → 「已处理完」。 */}
      {pendingReviews.length === 0 && queueCards.length === 0 && (
        // W7b：共享 PanelEmpty（锚 data-craft-empty / -kind 保留）；只有「已处理完」带星芒
        // （完成反馈位），未知 / 进行中 / 有待蒸馏是提示态不装饰（design §10 星芒预算）。
        <PanelEmpty
          className="materials-state"
          data-craft-empty="queue"
          data-craft-empty-kind={emptyKind}
          iconName={emptyKind === 'done' ? 'check' : emptyKind === 'unknown' ? 'info' : 'dataUsage'}
          decorated={emptyKind === 'done'}
          title={
            !batchKnown
              ? t('craft.queue.emptyUnknown')
              : batchTargets.length > 0
                ? t('craft.queue.emptyWithTargets', { count: batchTargets.length })
                : distillRunningCount > 0
                  ? t('craft.queue.emptyRunning')
                  : t('craft.queue.emptyDone')
          }
          actions={
            emptyKind === 'done' ? (
              <Button
                type="button"
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="upload" />}
                onClick={() => useAppStore.getState().setActivePage('materials')}
              >
                {t('craft.queue.importMaterialsCta')}
              </Button>
            ) : undefined
          }
        />
      )}
    </div>
  );
}
