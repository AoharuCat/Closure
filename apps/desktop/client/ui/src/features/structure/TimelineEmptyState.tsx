import { useShallow } from 'zustand/react/shallow';
import { outlineV2Schema } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { EmptyState } from '../../shared/components/EmptyState';
import { StructureIcon } from './structureIcons';

type EpisodeOutlineLike = { index: number }[];

/**
 * Story 1.5 Phase B (design §1.1 / prd R4): empty state for the structure page
 * when scene_graph is absent/empty. The timeline is *derived* from scene_graph,
 * so there is nothing to render until story-planner produces one.
 * The CTA opens the AgentPanel for conversation; it does NOT run story-planner (Epic 4 / ADR-17). Zero
 * fabrication (落地公理): no skeleton rows/placeholder graph.
 *
 * ── F6（2026-09-28 Fluent 2 迁移·结构片，§7.4 空态口径）──
 * 双态区分（真数据判别——outline/episode_outlines 实存与否）：
 *   - 无任何大纲数据：维持 1.5 期单 CTA（打开 Agent 面板聊出第一版场景图）。
 *   - **已有大纲、尚未编排场景**（phases/episode_outlines 实存而 scene_graph 空）：
 *     文案如实说「已有大纲，尚未编排场景」，双入口 = 打开大纲（setActivePage
 *     'outline'，真实页面跳转）+ 与工作台讨论（既有 agent 面板开合通道）。不画
 *     假结构、不承诺不存在的动作；Material ligature（account_tree/smart_toy）随
 *     本片清零（StructureIcon org / Fluent 白名单 bot）。
 */
export type TimelineEmptyStateProps = {
  /** 可选手动新建场景入口：由 StructurePage 传入（非沙盒时启用），不破坏既有独立单测。 */
  onCreateScene?: () => void;
};

export function TimelineEmptyState({ onCreateScene }: TimelineEmptyStateProps = {}) {
  const { resolvedLocale, setAgentPanelOpen, setActivePage, rawOutline, rawEpisodes } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      setAgentPanelOpen: s.setAgentPanelOpen,
      setActivePage: s.setActivePage,
      rawOutline: s.creativeFields.outline,
      rawEpisodes: s.creativeFields.episode_outlines as EpisodeOutlineLike | undefined,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  // 大纲实存判别（真数据，非推断）：outline 过 safeParse 有 phases，或
  // episode_outlines 为非空数组。两者皆缺 = 从零起步态。
  const parsed = outlineV2Schema.safeParse(rawOutline);
  const hasOutline =
    (parsed.success && parsed.data.phases.length > 0) ||
    (Array.isArray(rawEpisodes) && rawEpisodes.length > 0);

  return (
    // W6（design §12.2）：改用统一 EmptyState（图标徽章 + 星芒线稿 + 标题 + 说明 +
    // 操作）。根类 .structure-empty / data-empty-variant / data-empty-action 契约不变；
    // 动作钮仍走 actions 槽里的自有 Button（保留 data-empty-action 语义锚）。真正的
    // 空库态保留星芒装饰（design-system §10 星芒预算）。
    <EmptyState
      className="structure-empty"
      data-empty-variant={hasOutline ? 'outline' : 'none'}
      icon={<StructureIcon name="diagram" />}
      title={hasOutline ? t('structure.emptyOutlineTitle') : t('structure.emptyTitle')}
      description={hasOutline ? t('structure.emptyOutlineDesc') : t('structure.emptyDesc')}
      actions={
        hasOutline ? (
          <>
            {onCreateScene && (
              <Button
                appearance="primary"
                data-empty-action="create-scene"
                icon={<FluentIcon name="add" />}
                onClick={onCreateScene}
              >
                {t('structure.toolbar.createScene')}
              </Button>
            )}
            <Button
              appearance={onCreateScene ? 'secondary' : 'primary'}
              data-empty-action="open-outline"
              icon={<FluentIcon name="book" />}
              onClick={() => setActivePage('outline')}
            >
              {t('structure.emptyOpenOutline')}
            </Button>
            <Button
              appearance="secondary"
              data-empty-action="open-agent"
              icon={<FluentIcon name="bot" />}
              onClick={() => setAgentPanelOpen(true)}
            >
              {t('structure.emptyCta')}
            </Button>
          </>
        ) : (
          <>
            {onCreateScene && (
              <Button
                appearance="primary"
                data-empty-action="create-scene"
                icon={<FluentIcon name="add" />}
                onClick={onCreateScene}
              >
                {t('structure.toolbar.createScene')}
              </Button>
            )}
            <Button
              appearance={onCreateScene ? 'secondary' : 'primary'}
              data-empty-action="open-agent"
              icon={<FluentIcon name="bot" />}
              onClick={() => setAgentPanelOpen(true)}
            >
              {t('structure.emptyCta')}
            </Button>
          </>
        )
      }
    />
  );
}
