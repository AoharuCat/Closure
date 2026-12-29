import { InlineNotice } from '../../shared/components/feedback';
import { Badge, Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import type {
  ChainTimelineState,
  NeedsVerificationItemSummary,
} from '../../shared/store/chainTimeline';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { ChainOutcome } from './ChainOutcome';
import { ChapterPovAuditSection } from './ChapterPovAuditSection';
import type {
  ChapterAlignedReferenceResult,
  ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';
import './writingReviewCards.css';

export interface PostWriteVerificationTabProps {
  sessionId: string | null;
  run?: ChainRunState;
  timeline?: ChainTimelineState;
  needsVerification?: readonly NeedsVerificationItemSummary[];
  needsVerificationCount?: number;
  onDispatchResearch?: (item: NeedsVerificationItemSummary) => void;
  chapter?: ExtendedNovelChapterMeta | null;
  manuscriptText?: string;
  reference?: ChapterAlignedReferenceResult | null;
  onTriggerMemorySync?: () => void;
  memorySyncBusy?: boolean;
  memorySyncNeeded?: boolean;
  onOpenAuditRescue?: () => void;
  readOnlySandbox?: boolean;
  className?: string;
}

export function PostWriteVerificationTab({
  sessionId,
  run,
  timeline,
  needsVerification,
  needsVerificationCount,
  onDispatchResearch,
  chapter = null,
  manuscriptText = '',
  reference = null,
  onTriggerMemorySync,
  memorySyncBusy = false,
  memorySyncNeeded = false,
  onOpenAuditRescue,
  readOnlySandbox: readOnlyProp,
  className,
}: PostWriteVerificationTabProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const { t } = useI18n(resolvedLocale);

  const effectiveSandbox = readOnlyProp ?? isSandboxShowcaseMeta(currentProject);
  const verificationItems = needsVerification ?? timeline?.needsVerification ?? [];
  const totalVerificationCount =
    needsVerificationCount ?? timeline?.needsVerificationCount ?? verificationItems.length;
  const rootClass = ['post-write-tab', className].filter(Boolean).join(' ');

  return (
    <div className={rootClass} data-testid="post-write-verification-tab">
      {sessionId && run ? (
        <ChainOutcome sessionId={sessionId} run={run} timeline={timeline} />
      ) : null}

      {onTriggerMemorySync || onOpenAuditRescue ? (
        <div className="post-write-tab__actions" data-testid="post-write-actions">
          {onTriggerMemorySync ? (
            <Button
              appearance={memorySyncNeeded ? 'primary' : 'secondary'}
              size="small"
              type="button"
              disabled={effectiveSandbox || memorySyncBusy || !chapter}
              icon={
                memorySyncBusy ? (
                  <Spinner size="tiny" />
                ) : (
                  <FluentIcon name="refresh" width={14} height={14} />
                )
              }
              data-testid="post-write-memory-sync-btn"
              onClick={onTriggerMemorySync}
            >
              {t(
                memorySyncBusy
                  ? 'writingPage.postWrite.syncingMemoryBtn'
                  : 'writingPage.postWrite.syncMemoryBtn',
              )}
            </Button>
          ) : null}
          {onOpenAuditRescue ? (
            <Button
              appearance="subtle"
              size="small"
              type="button"
              icon={<FluentIcon name="shield" width={14} height={14} />}
              data-testid="post-write-audit-rescue-btn"
              onClick={onOpenAuditRescue}
            >
              {t('writingPage.postWrite.openRescueBtn')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {effectiveSandbox ? (
        <InlineNotice intent="warning" compact data-testid="post-write-sandbox-notice">
          {t('writingPage.directorReview.sandboxReadonlyHint')}
        </InlineNotice>
      ) : null}

      {verificationItems.length > 0 ? (
        <section
          className="five-signal-group"
          aria-label={t('writingPage.postWrite.verifyListTitle')}
          data-testid="post-write-verify-list"
        >
          <div className="inline-review-tray__head">
            <span className="five-signal-group__label">
              {t('writingPage.postWrite.verifyListTitle')}
            </span>
            <Badge
              appearance="tint"
              color="warning"
              size="small"
              shape="rounded"
              data-testid="post-write-verify-count"
            >
              {t('writingPage.postWrite.verifyCount', { count: totalVerificationCount })}
            </Badge>
          </div>
          {verificationItems.map((item, idx) => {
            const key = item.id ?? `${idx}-${item.claim.slice(0, 24)}`;
            return (
              <article
                key={key}
                className="post-write-verify-card"
                data-testid="post-write-verify-item"
              >
                <p className="post-write-verify-card__claim">{item.claim}</p>
                {item.reason ? (
                  <p className="post-write-verify-card__reason">{item.reason}</p>
                ) : null}
                {item.quote ? (
                  <blockquote className="post-write-verify-card__quote">{item.quote}</blockquote>
                ) : null}
                {onDispatchResearch ? (
                  <div className="post-write-verify-card__actions">
                    <Button
                      appearance="secondary"
                      size="small"
                      type="button"
                      disabled={effectiveSandbox}
                      icon={<FluentIcon name="search" width={13} height={13} />}
                      data-testid={`dispatch-research-${idx}`}
                      onClick={() => onDispatchResearch(item)}
                    >
                      {t('writingPage.postWrite.handoffResearchBtn')}
                    </Button>
                  </div>
                ) : null}
              </article>
            );
          })}
        </section>
      ) : null}

      {chapter && reference ? (
        <ChapterPovAuditSection
          chapter={chapter}
          manuscriptText={manuscriptText}
          reference={reference}
        />
      ) : null}
    </div>
  );
}
