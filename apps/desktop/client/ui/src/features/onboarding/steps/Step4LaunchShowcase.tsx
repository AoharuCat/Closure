import { Button, FluentIcon, Spinner } from '../../../shared/components/fluent';

export interface Step4LaunchShowcaseProps {
  t: (key: string, params?: Record<string, string | number>) => string;
  appearanceLabel: string;
  hasModelReady: boolean;
  launching: boolean;
  launchError: string | null;
  busy: boolean;
  onLaunchShowcase: () => void;
  onCreateFirstProject: () => void;
}

/** Strip decorative leading Emoji/star glyphs so FluentIcon is the sole visual icon (M-P2-18). */
function stripDecorativeEmoji(label: string): string {
  return label.replace(
    /^(?:[\u{2728}\u{1F3AF}\u{1F680}\u{1F4A1}\u{2727}\u{2726}\u{21BA}\u{2B50}]|\uFE0F)+\s*/gu,
    '',
  );
}

export function Step4LaunchShowcase({
  t,
  appearanceLabel,
  hasModelReady,
  launching,
  launchError,
  busy,
  onLaunchShowcase,
  onCreateFirstProject,
}: Step4LaunchShowcaseProps) {
  const showcaseBadge = stripDecorativeEmoji(t('guide.v3.step4.showcaseBadge'));
  const showcaseCtaLabel = stripDecorativeEmoji(
    t(launching ? 'guide.v3.step4.showcaseLaunching' : 'guide.v3.step4.showcaseCta'),
  );
  return (
    <div className="closure-onb-step closure-onb-step--launch" data-onboarding-step="4">
      <header className="closure-onb-step__header">
        <h2 className="closure-onb-step__title">{t('guide.v3.step4.title')}</h2>
        <p className="closure-onb-step__subtitle">{t('guide.v3.step4.subtitle')}</p>
      </header>

      {/* Core Readiness Capsules */}
      <div className="closure-onb-ready-pills">
        <span className="closure-onb-ready-pill closure-onb-ready-pill--ok">
          <FluentIcon name="check" />
          <span>{appearanceLabel}</span>
        </span>
        <span
          className={`closure-onb-ready-pill ${
            hasModelReady ? 'closure-onb-ready-pill--ok' : 'closure-onb-ready-pill--neutral'
          }`}
          data-testid="onboarding-step4-model-pill"
        >
          <FluentIcon name={hasModelReady ? 'check' : 'info'} />
          <span>
            {t(hasModelReady ? 'guide.v3.step4.pillModelReady' : 'guide.v3.step4.pillModelOffline')}
          </span>
        </span>
      </div>

      {/* Primary Recommended Action Card: Magical Girl Rice Shower Live Showcase */}
      <section className="closure-onb-launch-hero">
        <span className="closure-onb-launch-hero__badge">{showcaseBadge}</span>
        <h3 className="closure-onb-launch-hero__title">{t('guide.v3.step4.showcaseTitle')}</h3>
        <p className="closure-onb-launch-hero__desc">{t('guide.v3.step4.showcaseDesc')}</p>
        <div className="closure-onb-launch-hero__actions">
          <Button
            appearance="primary"
            size="medium"
            data-testid="onboarding-cta-showcase-tour"
            className="closure-onb-launch-hero__cta"
            disabled={busy || launching}
            icon={launching ? <Spinner size="tiny" /> : <FluentIcon name="sparkle" />}
            onClick={onLaunchShowcase}
          >
            {showcaseCtaLabel}
          </Button>
        </div>
        {launchError && (
          <p
            className="closure-onb-inline-error"
            role="alert"
            data-testid="onboarding-launch-error"
          >
            {launchError}
          </p>
        )}
      </section>

      {/* Secondary Action Card: Create First Project Directly */}
      <section className="closure-onb-launch-secondary">
        <div className="closure-onb-launch-secondary__info">
          <h3 className="closure-onb-launch-secondary__title">{t('guide.v3.step4.createTitle')}</h3>
          <p className="closure-onb-launch-secondary__desc">{t('guide.v3.step4.createDesc')}</p>
        </div>
        <Button
          appearance="secondary"
          size="small"
          data-testid="onboarding-cta-new-project"
          disabled={busy || launching}
          icon={<FluentIcon name="add" />}
          onClick={onCreateFirstProject}
        >
          {t('guide.v3.step4.createCta')}
        </Button>
      </section>
    </div>
  );
}
