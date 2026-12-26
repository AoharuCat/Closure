import { useState, type ReactElement } from 'react';
import { FluentIcon } from '../../../shared/components/fluent';
import { ContentTransition } from '../../../shared/components/motion';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { EmotionPacingWorkbench } from './EmotionPacingWorkbench';
import { InfoReleaseMatrixPanel } from './InfoReleaseMatrixPanel';
import './flowTabs.css';

export interface FlowWorkbenchTabProps {
  onSelectScene: (sceneId: string) => void;
  onJumpToStreamChapter?: (chapterIndex: number) => void;
}

type FlowSubView = 'emotion' | 'infogap';

export function FlowWorkbenchTab({
  onSelectScene,
  onJumpToStreamChapter,
}: FlowWorkbenchTabProps): ReactElement {
  const locale = useAppStore((s) => s.resolvedLocale);
  const { tOr } = useI18n(locale);
  const [subView, setSubView] = useState<FlowSubView>('emotion');

  return (
    <div className="flow-wb-root" data-testid="flow-workbench-tab">
      <div className="flow-wb-subbar">
        <div className="flow-wb-subbar__left">
          <SegmentedControl<FlowSubView>
            size="sm"
            variant="compact"
            aria-label={tOr('structure.v3.flowSubViewLabel', '情绪与信息流子视图')}
            value={subView}
            onChange={setSubView}
            options={[
              {
                value: 'emotion',
                label: tOr('structure.v3.subTabEmotion', '情绪与节奏'),
                icon: <FluentIcon name="dataUsage" width={14} height={14} />,
                testId: 'flow-subtab-emotion',
              },
              {
                value: 'infogap',
                label: tOr('structure.v3.subTabInfoGap', '信息差矩阵'),
                icon: <FluentIcon name="eye" width={14} height={14} />,
                testId: 'flow-subtab-infogap',
              },
            ]}
          />
        </div>
        <div className="flow-wb-subbar__right">
          <span className="infogap-row-text">
            {subView === 'emotion'
              ? tOr(
                  'structure.v3.flowEmotionHint',
                  '左轨编辑读者情绪蓄水池与节奏，右轨记录作者执笔热力与追读脉冲',
                )
              : tOr(
                  'structure.v3.flowInfoGapHint',
                  '维护读者、主角、他者三方知情差，并与右侧正文实证认知对照',
                )}
          </span>
        </div>
      </div>

      <ContentTransition transitionKey={subView} distance={6} className="flow-wb-transition">
        {subView === 'emotion' ? (
          <EmotionPacingWorkbench
            onSelectScene={onSelectScene}
            onJumpToStreamChapter={onJumpToStreamChapter}
          />
        ) : (
          <InfoReleaseMatrixPanel onSelectScene={onSelectScene} />
        )}
      </ContentTransition>
    </div>
  );
}
