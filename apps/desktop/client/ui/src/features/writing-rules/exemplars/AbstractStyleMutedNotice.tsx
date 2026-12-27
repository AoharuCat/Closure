import { STYLE_STAGE_SLOTS, type WritingRulesConfig } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../../shared/components/feedback';
import './styleExemplars.css';

export interface AbstractStyleMutedNoticeProps {
  t: (key: string, vars?: Record<string, string | number>) => string;
  compact?: boolean;
  testId?: string;
}

export function AbstractStyleMutedNotice({
  t,
  compact = false,
  testId = 'abstract-style-muted-notice',
}: AbstractStyleMutedNoticeProps) {
  return (
    <InlineNotice
      intent="info"
      compact={compact}
      data-testid={testId}
      title={t('writingRulesStudio.exemplars.abstractMutedTitle')}
    >
      {t('writingRulesStudio.exemplars.abstractMutedDesc')}
    </InlineNotice>
  );
}

export function StageSlotTakeoverBadges({
  abstractStyleMuted,
  mutedSlot,
  isChapterTitle,
  userCustomized,
  t,
}: {
  abstractStyleMuted: boolean;
  mutedSlot: boolean;
  isChapterTitle: boolean;
  userCustomized?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  return (
    <>
      {mutedSlot && (
        <Badge size="small" shape="rounded" appearance="tint" color="informative">
          {t('writingRulesStudio.exemplars.stageTakenOverBadge')}
        </Badge>
      )}
      {abstractStyleMuted && isChapterTitle && (
        <Badge size="small" shape="rounded" appearance="tint" color="success">
          {t('writingRulesStudio.exemplars.stageStillActiveBadge')}
        </Badge>
      )}
      {userCustomized && (
        <Badge size="small" appearance="tint" color="warning">
          {t('writingRulesStudio.fiveStage.customizedBadge')}
        </Badge>
      )}
    </>
  );
}

export function EmptyFiveStageWarningBanner({
  config,
  t,
}: {
  config: WritingRulesConfig;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const hasFilledCards = STYLE_STAGE_SLOTS.some((slot) => Boolean(config.fiveStageStyle?.[slot]));
  if (hasFilledCards) return null;
  const activeBaseStylePack = config.cameraDiscipline.contextualSubPacks.baseStylePack;
  const activeBasePackLabel = t(`writingRulesStudio.camera.d7BasePacks.${activeBaseStylePack}`);
  return (
    <AlertBanner
      intent="warning"
      data-testid="empty-five-stage-warning"
      data-base-style-pack={activeBaseStylePack}
      data-style-confirmed={config.styleConfirmed === true ? 'true' : 'false'}
    >
      {t(
        config.styleConfirmed === true
          ? 'writingRulesStudio.fiveStage.emptyLockedWarning'
          : 'writingRulesStudio.fiveStage.emptyBeforeLockWarning',
        { basePack: activeBasePackLabel },
      )}
    </AlertBanner>
  );
}

export function FiveStageTopNotices({
  styleEstablished,
  abstractStyleMuted,
  config,
  onWakeAi,
  onOpenDecon,
  onStartCustom,
  chapterCount,
  t,
}: {
  styleEstablished: boolean;
  abstractStyleMuted: boolean;
  config: WritingRulesConfig;
  onWakeAi?: () => void;
  onOpenDecon?: () => void;
  onStartCustom: () => void;
  chapterCount: number;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  return (
    <>
      {!styleEstablished && (
        <UnestablishedStyleBanner
          onWakeAi={onWakeAi}
          onOpenDecon={onOpenDecon}
          onStartCustom={onStartCustom}
          chapterCount={chapterCount}
          t={t}
        />
      )}
      {!abstractStyleMuted && <EmptyFiveStageWarningBanner config={config} t={t} />}
    </>
  );
}

export function UnestablishedStyleBanner({
  onWakeAi,
  onOpenDecon,
  onStartCustom,
  chapterCount = 0,
  t,
}: {
  onWakeAi?: () => void;
  onOpenDecon?: () => void;
  onStartCustom: () => void;
  chapterCount?: number;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const descKey =
    chapterCount > 0
      ? 'writingRulesStudio.exemplars.unboundDesc'
      : 'writingRulesStudio.fiveStage.unestablishedDesc';
  return (
    <div
      className="wr-unestablished-card"
      role="region"
      aria-label={t('writingRulesStudio.fiveStage.unestablishedTitle')}
      data-testid="writing-style-unestablished-banner"
    >
      <div className="wr-unestablished-card__icon">
        <FluentIcon name="sparkle" />
      </div>
      <div className="wr-unestablished-card__body">
        <h3 className="wr-unestablished-card__title">
          {t('writingRulesStudio.fiveStage.unestablishedTitle')}
        </h3>
        <p className="wr-unestablished-card__desc">{t(descKey)}</p>
      </div>
      <div className="wr-unestablished-card__actions">
        {onWakeAi && (
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="bot" />}
            data-testid="unestablished-wake-ai-btn"
            onClick={onWakeAi}
          >
            {t('writingRulesStudio.fiveStage.unestablishedWakeAiBtn')}
          </Button>
        )}
        {onOpenDecon && (
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="book" />}
            data-testid="unestablished-open-decon-btn"
            onClick={onOpenDecon}
          >
            {t('writingRulesStudio.exemplars.unboundCta')}
          </Button>
        )}
        <Button
          size="small"
          appearance="subtle"
          data-testid="unestablished-start-custom-btn"
          onClick={onStartCustom}
        >
          {t('writingRulesStudio.fiveStage.unestablishedCustomBtn')}
        </Button>
      </div>
    </div>
  );
}
