import { Button, FluentIcon } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { getTourCopy } from './tourSteps';
import { isSandboxShowcaseProject, useTourStore } from './tourStore';
import './SpotlightTourOverlay.css';

export function ShowcaseSandboxBanner() {
  const currentProject = useAppStore((s) => s.currentProject);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { tOr } = useI18n(resolvedLocale);
  const busy = useTourStore((s) => s.busy);
  const startTour = useTourStore((s) => s.startTour);
  const resetShowcase = useTourStore((s) => s.resetShowcase);
  const exitShowcaseAndCreateProject = useTourStore((s) => s.exitShowcaseAndCreateProject);

  if (!isSandboxShowcaseProject(currentProject)) {
    return null;
  }

  const fallback = getTourCopy(resolvedLocale);
  const bannerTitle = tOr('guide.tour.bannerTitle', fallback.bannerTitle);
  const bannerSubtitle = tOr('guide.tour.bannerSubtitle', fallback.bannerSubtitle);
  const bannerRestartTour = tOr('guide.tour.bannerRestartTour', fallback.bannerRestartTour);
  const bannerResetSandbox = tOr('guide.tour.bannerResetSandbox', fallback.bannerResetSandbox);
  const bannerExitCreate = tOr('guide.tour.bannerExitCreate', fallback.bannerExitCreate);

  return (
    <aside
      className="showcase-sandbox-banner"
      role="region"
      aria-label={bannerTitle}
      data-testid="showcase-sandbox-banner"
    >
      <div className="showcase-sandbox-banner__lead">
        <span className="showcase-sandbox-banner__badge">
          <FluentIcon name="sparkle" width={13} height={13} />
          <span>{bannerTitle}</span>
        </span>
        <span className="showcase-sandbox-banner__subtitle">{bannerSubtitle}</span>
      </div>
      <div className="showcase-sandbox-banner__actions">
        <Button
          size="small"
          appearance="secondary"
          icon={<FluentIcon name="play" />}
          className="showcase-sandbox-banner__btn"
          disabled={busy}
          data-testid="sandbox-restart-tour-btn"
          onClick={() => startTour(0)}
        >
          {bannerRestartTour}
        </Button>
        <Button
          size="small"
          appearance="secondary"
          icon={<FluentIcon name="refresh" />}
          className="showcase-sandbox-banner__btn"
          disabled={busy}
          data-testid="sandbox-reset-btn"
          onClick={() => {
            void resetShowcase();
          }}
        >
          {bannerResetSandbox}
        </Button>
        <Button
          size="small"
          appearance="primary"
          icon={<FluentIcon name="add" />}
          className="showcase-sandbox-banner__btn showcase-sandbox-banner__btn--primary"
          disabled={busy}
          data-testid="sandbox-exit-create-btn"
          onClick={() => {
            void exitShowcaseAndCreateProject();
          }}
        >
          {bannerExitCreate}
        </Button>
      </div>
    </aside>
  );
}
