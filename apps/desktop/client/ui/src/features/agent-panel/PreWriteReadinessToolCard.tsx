import type { PreWriteFailedCheck, PreWriteGateDomain } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { requestConfirm } from '../../shared/components/shells';
import { useAppStore } from '../../shared/store/appStore';
import { useDeconStore } from '../../shared/store/deconStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import {
  formatPreWriteCheckAuthorHint,
  formatPreWriteCheckSummary,
} from '../outline/preWriteReadinessI18n';
import { resolveValveCheckJumpTarget } from '../outline/preWriteReadinessStore';
import { isUnskippablePreWriteCheck } from '../outline/PreWriteSkipConfirmSection';
import '../writing-rules/exemplars/styleExemplars.css';

export interface ParsedPreWriteGateMetadata {
  readonly kind: 'prewrite-readiness-blocked' | 'prewrite-skip-confirmation-required';
  readonly failureCode?: string;
  readonly episodeId: string;
  readonly chapterNumber: number | null;
  readonly confirmToken?: string;
  readonly ttlSeconds?: number;
  readonly unskippableCheckIds: readonly string[];
  readonly missingChecks: readonly PreWriteFailedCheck[];
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function resolvePreWriteChapterNumber(
  rec: Record<string, unknown>,
  valveObj: Record<string, unknown> | undefined,
  episodeId: string,
): number | null {
  const fromRec = asPositiveInt(rec.chapterNumber);
  if (fromRec !== null) return fromRec;
  const fromValve = asPositiveInt(valveObj?.chapterNumber);
  if (fromValve !== null) return fromValve;
  const trimmedEp = episodeId.trim();
  const tailMatch = /(?:^|[-_])(\d+)$/.exec(trimmedEp);
  if (tailMatch) {
    const parsed = Number(tailMatch[1]);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function asCheckList(raw: unknown): PreWriteFailedCheck[] {
  if (!Array.isArray(raw)) return [];
  const out: PreWriteFailedCheck[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.checkId !== 'string' || !rec.checkId.trim()) continue;
    const domain =
      typeof rec.domain === 'string' && rec.domain.trim()
        ? (rec.domain.trim() as PreWriteGateDomain)
        : 'book_foundation';
    out.push({
      checkId: rec.checkId.trim(),
      domain,
      passed: false,
      remediationTrack:
        rec.remediationTrack === 'auto_remediable_by_leader'
          ? 'auto_remediable_by_leader'
          : 'requires_author_input',
      summaryZh: '',
      authorQuestionHint:
        typeof rec.authorQuestionHint === 'string' ? rec.authorQuestionHint : undefined,
      details:
        rec.details && typeof rec.details === 'object'
          ? (rec.details as Record<string, unknown>)
          : undefined,
      suggestedTools: Array.isArray(rec.suggestedTools)
        ? rec.suggestedTools.filter((x): x is string => typeof x === 'string')
        : [],
    });
  }
  return out;
}

export function extractPreWriteGateMetadata(metadata: unknown): ParsedPreWriteGateMetadata | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const rec = metadata as Record<string, unknown>;
  const rawKind = rec.type ?? rec.status;
  if (
    rawKind !== 'prewrite-readiness-blocked' &&
    rawKind !== 'prewrite-skip-confirmation-required'
  ) {
    return null;
  }
  const valveObj =
    rec.readinessValve && typeof rec.readinessValve === 'object'
      ? (rec.readinessValve as Record<string, unknown>)
      : undefined;
  const missingChecks = asCheckList(rec.missingChecks ?? valveObj?.failedChecks);
  const unskippableCheckIds = Array.isArray(rec.unskippableCheckIds)
    ? rec.unskippableCheckIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : [];
  const episodeId = typeof rec.episodeId === 'string' ? rec.episodeId : '';
  return {
    kind: rawKind,
    failureCode: typeof rec.failureCode === 'string' ? rec.failureCode : undefined,
    episodeId,
    chapterNumber: resolvePreWriteChapterNumber(rec, valveObj, episodeId),
    confirmToken: typeof rec.confirmToken === 'string' ? rec.confirmToken : undefined,
    ttlSeconds:
      typeof rec.ttlSeconds === 'number' && Number.isFinite(rec.ttlSeconds)
        ? rec.ttlSeconds
        : undefined,
    unskippableCheckIds,
    missingChecks,
  };
}

export function isPreWriteReadinessToolResult(metadata: unknown): boolean {
  return extractPreWriteGateMetadata(metadata) !== null;
}

export function PreWriteReadinessToolCard({ metadata }: { metadata: unknown }) {
  const gate = extractPreWriteGateMetadata(metadata);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const setActiveSidebarPanel = useAppStore((s) => s.setActiveSidebarPanel);
  const setProjectTreeOpen = useAppStore((s) => s.setProjectTreeOpen);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const setDeconWizardOpen = useDeconStore((s) => s.setDeconWizardOpen);
  const sendAgentMessage = useAppStore((s) => s.sendAgentMessage);
  const { t } = useI18n(resolvedLocale);

  if (!gate) return null;

  const isSandbox =
    gate.failureCode === 'sandbox-skip-forbidden' || isSandboxShowcaseMeta(currentProject);
  const hasUnskippable =
    gate.failureCode === 'unskippable-check-present' ||
    gate.unskippableCheckIds.length > 0 ||
    gate.missingChecks.some((c) => isUnskippablePreWriteCheck(c));
  const skipBlocked = isSandbox || hasUnskippable;

  const handleJump = (check: PreWriteFailedCheck) => {
    const dest = resolveValveCheckJumpTarget(check);
    if (dest.kind === 'page') setActivePage(dest.page);
    else if (dest.kind === 'sidebar') {
      setProjectTreeOpen?.(true);
      setActiveSidebarPanel(dest.panel);
    } else if (dest.kind === 'settings') {
      openSettingsSection?.(dest.section);
    }
  };

  const handleOpenDeconLightweight = () => {
    setActivePage('decon');
    setDeconWizardOpen(true);
  };

  const handleConfirmSkip = async () => {
    if (skipBlocked) return;
    const confirmed = await requestConfirm({
      title:
        gate.chapterNumber !== null
          ? t('agent.prewriteGate.skipConfirmTitle', { chapter: gate.chapterNumber })
          : t('agent.prewriteGate.skipConfirmTitleCurrent'),
      message:
        gate.chapterNumber !== null
          ? t('agent.prewriteGate.skipConfirmBody', {
              chapter: gate.chapterNumber,
              count: gate.missingChecks.length,
            })
          : t('agent.prewriteGate.skipConfirmBodyCurrent', {
              count: gate.missingChecks.length,
            }),
      confirmLabel: t('agent.prewriteGate.skipBtn'),
      variant: 'warning',
    });
    if (!confirmed) return;
    const message =
      gate.chapterNumber !== null
        ? gate.confirmToken
          ? t('agent.prewriteGate.skipAuthorMessageWithToken', {
              chapter: gate.chapterNumber,
              token: gate.confirmToken,
            })
          : t('agent.prewriteGate.skipAuthorMessage', {
              chapter: gate.chapterNumber,
            })
        : gate.confirmToken
          ? t('agent.prewriteGate.skipAuthorMessageWithTokenCurrent', {
              token: gate.confirmToken,
            })
          : t('agent.prewriteGate.skipAuthorMessageCurrent');
    await sendAgentMessage(message);
  };

  const bannerTitle =
    gate.chapterNumber !== null
      ? t(
          gate.kind === 'prewrite-skip-confirmation-required'
            ? 'agent.prewriteGate.skipBannerTitle'
            : 'agent.prewriteGate.blockedBannerTitle',
          { chapter: gate.chapterNumber },
        )
      : t(
          gate.kind === 'prewrite-skip-confirmation-required'
            ? 'agent.prewriteGate.skipBannerTitleCurrent'
            : 'agent.prewriteGate.blockedBannerTitleCurrent',
        );
  const bannerBody = t(
    isSandbox
      ? 'agent.prewriteGate.sandboxBlockedDesc'
      : hasUnskippable
        ? 'agent.prewriteGate.noModelBlockedDesc'
        : gate.failureCode === 'requires-author-turn-confirmation'
          ? 'agent.prewriteGate.sameTurnRejectedDesc'
          : 'agent.prewriteGate.blockedBannerDesc',
  );

  return (
    <div className="se-gate-card" data-testid="prewrite-readiness-tool-card">
      <AlertBanner intent="warning" compact title={bannerTitle}>
        {bannerBody}
      </AlertBanner>

      {gate.missingChecks.length > 0 && (
        <ul className="se-gate-list">
          {gate.missingChecks.map((check) => {
            const dest = resolveValveCheckJumpTarget(check);
            const summaryText = formatPreWriteCheckSummary(
              check,
              {
                chapterNumber: gate.chapterNumber ?? undefined,
                humanizeFallback: () => t('agent.prewriteGate.unknownCheckFallback'),
              },
              t,
            );
            const hintText = formatPreWriteCheckAuthorHint(
              check,
              {
                chapterNumber: gate.chapterNumber ?? undefined,
                episodeTitle:
                  gate.episodeId ||
                  (gate.chapterNumber !== null ? String(gate.chapterNumber) : undefined),
                humanizeFallback: () => '',
              },
              t,
            );
            const isStyleCheck = check.checkId === 'foundation.writing_style_established';
            return (
              <li
                key={check.checkId}
                className="se-gate-item"
                data-testid={`prewrite-gate-item-${check.checkId}`}
              >
                <div className="se-gate-item-main">
                  <div className="se-gate-item-title">
                    <Badge size="small" shape="rounded" appearance="tint" color="warning">
                      {t(`outlinePage.readinessValve.domain_${check.domain}`)}
                    </Badge>
                    <span>{summaryText}</span>
                  </div>
                  {hintText && <p className="se-gate-item-hint">{hintText}</p>}
                </div>
                <div className="se-gate-item-actions">
                  {dest.kind !== 'workbench' && (
                    <Button
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="openInNew" />}
                      data-testid={`prewrite-gate-jump-${check.checkId}`}
                      onClick={() => handleJump(check)}
                    >
                      {t(dest.labelKey)}
                    </Button>
                  )}
                  {isStyleCheck && (
                    <Button
                      size="small"
                      appearance="primary"
                      icon={<FluentIcon name="sparkle" />}
                      data-testid="prewrite-gate-open-decon-btn"
                      onClick={handleOpenDeconLightweight}
                    >
                      {t('agent.prewriteGate.openDeconLightweightBtn')}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!skipBlocked && (
        <div className="se-skip-section">
          <span className="se-card-meta">{t('agent.prewriteGate.skipRiskHint')}</span>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="warning" />}
            data-testid="prewrite-gate-skip-btn"
            onClick={() => {
              void handleConfirmSkip();
            }}
          >
            {t('agent.prewriteGate.skipBtn')}
          </Button>
        </div>
      )}
    </div>
  );
}
