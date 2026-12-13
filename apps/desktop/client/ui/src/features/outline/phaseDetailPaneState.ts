import { createDetailPaneStore } from '../../shared/components/detail-pane';

/**
 * W11c（design §16.6）：大纲页阶段详情栏的会话级界面偏好——栏宽（默认 360，320–560）与
 * 上次所在标签页。不写 localStorage、不随项目切换重置（与结构页详情栏同口径）；测试在
 * `beforeEach` 调 `phaseDetailPaneStore.reset()`。
 */
export type PhaseDetailTab = 'summary' | 'episodes' | 'links';

export const PHASE_DETAIL_TABS: readonly PhaseDetailTab[] = ['summary', 'episodes', 'links'];

export const PHASE_DETAIL_PANE_WIDTH = { default: 360, min: 320, max: 560 } as const;

export const phaseDetailPaneStore = createDetailPaneStore<PhaseDetailTab>({
  tabs: PHASE_DETAIL_TABS,
  defaultTab: 'summary',
  width: PHASE_DETAIL_PANE_WIDTH,
});
