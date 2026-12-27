import {
  STYLE_STAGE_SLOTS,
  baseStylePackIdSchema,
  type BaseStylePackId,
  type StyleStageSlot,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Select } from '../../../shared/components/fluent';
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
  onChangeBaseStylePack,
  t,
}: {
  config: WritingRulesConfig;
  onChangeBaseStylePack?: (next: BaseStylePackId) => void;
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
      extraActions={
        onChangeBaseStylePack ? (
          <div className="wr-base-pack-quick-switch">
            <label
              htmlFor="wr-empty-warning-base-pack"
              className="wr-base-pack-quick-switch__label"
            >
              {t('writingRulesStudio.camera.d7BasePackLabel')}
            </label>
            <Select
              id="wr-empty-warning-base-pack"
              size="small"
              aria-label={t('writingRulesStudio.camera.d7BasePackLabel')}
              data-testid="empty-warning-base-pack-select"
              value={activeBaseStylePack}
              onChange={(_, data) => {
                const parsed = baseStylePackIdSchema.safeParse(data.value);
                if (parsed.success) onChangeBaseStylePack(parsed.data);
              }}
            >
              {baseStylePackIdSchema.options.map((packId) => (
                <option key={packId} value={packId}>
                  {t(`writingRulesStudio.camera.d7BasePacks.${packId}`)}
                </option>
              ))}
            </Select>
          </div>
        ) : undefined
      }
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
  onChangeBaseStylePack,
  onWakeAi,
  onOpenDecon,
  onStartCustom,
  chapterCount,
  t,
}: {
  styleEstablished: boolean;
  abstractStyleMuted: boolean;
  config: WritingRulesConfig;
  onChangeBaseStylePack?: (next: BaseStylePackId) => void;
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
      {!abstractStyleMuted && (
        <EmptyFiveStageWarningBanner
          config={config}
          onChangeBaseStylePack={onChangeBaseStylePack}
          t={t}
        />
      )}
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

export function UnsetFiveStageCard({
  slot,
  slotLabel,
  mutedSlot,
  abstractStyleMuted,
  swapOptions,
  onSwapSlot,
  onAddDirective,
  onAddAntiPattern,
  t,
}: {
  slot: StyleStageSlot;
  slotLabel: string;
  mutedSlot: boolean;
  abstractStyleMuted: boolean;
  swapOptions: React.ReactNode;
  onSwapSlot: (suiteId: string) => void;
  onAddDirective: () => void;
  onAddAntiPattern: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  return (
    <div
      className={`wr-stage-card is-unset${mutedSlot ? ' se-muted-stage-overlay' : ''}`}
      data-stage-slot={slot}
      data-stage-unset="true"
      data-abstract-muted={mutedSlot ? 'true' : undefined}
    >
      <div className="wr-stage-card-header">
        <div className="wr-stage-card-title-group">
          <span className="wr-stage-slot-pill">{slotLabel}</span>
          <Badge
            size="small"
            appearance="tint"
            color="subtle"
            data-testid={`stage-unset-badge-${slot}`}
          >
            {t('writingRulesStudio.fiveStage.unsetSlotBadge')}
          </Badge>
          <StageSlotTakeoverBadges
            abstractStyleMuted={abstractStyleMuted}
            mutedSlot={mutedSlot}
            isChapterTitle={slot === 'chapterTitle'}
            t={t}
          />
        </div>
        <div className="wr-stage-swap-control">
          <span className="wr-control-caption">
            {t('writingRulesStudio.fiveStage.slotSwapLabel')}
          </span>
          <Select
            size="small"
            aria-label={`${t('writingRulesStudio.fiveStage.slotSwapLabel')} ${slotLabel}`}
            data-testid={`swap-slot-${slot}`}
            value="__unset__"
            onChange={(_, data) => {
              if (data.value && data.value !== '__unset__') onSwapSlot(data.value);
            }}
          >
            <option value="__unset__">{t('writingRulesStudio.fiveStage.unsetSlotOption')}</option>
            {swapOptions}
          </Select>
        </div>
      </div>
      <div className="wr-stage-unset-body" data-testid={`stage-unset-body-${slot}`}>
        <span className="wr-muted-hint">{t('writingRulesStudio.fiveStage.unsetSlotHint')}</span>
        <div className="wr-stage-unset-actions">
          <Button
            size="small"
            appearance="subtle"
            className="wr-add-line-btn"
            data-testid={`add-directive-empty-${slot}`}
            onClick={onAddDirective}
          >
            {t('writingRulesStudio.fiveStage.addDirective')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            className="wr-add-line-btn"
            data-testid={`add-antipattern-empty-${slot}`}
            onClick={onAddAntiPattern}
          >
            {t('writingRulesStudio.fiveStage.addAntiPattern')}
          </Button>
        </div>
      </div>
    </div>
  );
}
