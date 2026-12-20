import { useId } from 'react';
import logoUrl from '../../assets/logo.png';
import { Portrait, usePortraitsEnabled } from '../../shared/components/Portrait';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { FadeRise, Sparkle } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { dispatchOnboardingAction, useOnboardingActionBridge } from '../../features/tour/tourStore';
import { getTourCopy } from '../../features/tour/tourSteps';
import '../../features/tour/SpotlightTourOverlay.css';

type ProjectsWelcomeProps = {
  greeting: string;
  subtitle: string;
  newLabel: string;
  openLabel: string;
  onNew: () => void;
  onOpen: () => void;
  showShowcaseLink?: boolean;
};

/**
 * 项目页欢迎区（design §7.3 / §6.1）：问候 + 副标题 + 主操作（新建 primary / 打开 secondary）
 * + 右侧精英一立绘 hero。
 *
 * 立绘退路：`Portrait` 在「显示立绘」关闭时返回 null，这里用同一个 `usePortraitsEnabled()`
 * 判定，关闭时换成 ≤96px 的 logo 角标，艺术列保留，布局不塌。静态星芒只放 1 处（立绘屏预算 ≤2，
 * 另一处留给下方空态时也不超）。
 */
const ONBOARDING_TOTAL_STEPS = 4;

export function ProjectsWelcome({
  greeting,
  subtitle,
  newLabel,
  openLabel,
  onNew,
  onOpen,
  showShowcaseLink = true,
}: ProjectsWelcomeProps) {
  const showPortraits = usePortraitsEnabled();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const onboarding = useAppStore((s) => s.onboarding);
  const copy = getTourCopy(resolvedLocale);
  const titleId = useId();
  useOnboardingActionBridge(onNew);

  const isResumableOnboarding = onboarding?.status === 'in-progress';
  const resumeStep = Math.min(
    ONBOARDING_TOTAL_STEPS,
    Math.max(1, Math.round(onboarding?.wizardStep ?? 1)),
  );
  const wizardButtonLabel = isResumableOnboarding
    ? copy.welcomeResumeWizard(resumeStep, ONBOARDING_TOTAL_STEPS)
    : copy.welcomeOpenWizard;

  return (
    <section
      className={`projects-welcome ${showPortraits ? 'projects-welcome--portrait' : 'projects-welcome--logo'}`}
      aria-labelledby={titleId}
    >
      <FadeRise>
        <div className="projects-welcome-content">
          <h1 id={titleId} className="projects-welcome-greeting">
            {greeting}
          </h1>
          <p className="projects-welcome-subtitle">{subtitle}</p>
          <div className="projects-welcome-actions">
            <Button appearance="primary" icon={<FluentIcon name="add" />} onClick={onNew}>
              {newLabel}
            </Button>
            <Button appearance="secondary" icon={<FluentIcon name="openFolder" />} onClick={onOpen}>
              {openLabel}
            </Button>
          </div>
          <div className="projects-welcome-onboarding">
            {showShowcaseLink && (
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="sparkle" />}
                data-testid="welcome-open-showcase-btn"
                onClick={() => dispatchOnboardingAction({ type: 'start-showcase-tour' })}
              >
                {copy.welcomeOpenShowcase.replace(
                  /^[\u{2728}\u{1F3AF}\u{1F680}\u{21BA}\u{2B50}]+\s*/gu,
                  '',
                )}
              </Button>
            )}
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="settings" />}
              data-testid="welcome-open-wizard-btn"
              onClick={() => {
                if (isResumableOnboarding) {
                  useAppStore.getState().openGuide('full');
                } else {
                  useAppStore.getState().reopenFullOnboarding();
                }
              }}
            >
              {wizardButtonLabel.replace(/^[\u{2728}\u{1F3AF}\u{1F680}\u{21BA}\u{2B50}]+\s*/gu, '')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="book" />}
              data-testid="welcome-open-whats-new-btn"
              onClick={() => useAppStore.getState().openWhatsNewGuide()}
            >
              {copy.welcomeOpenWhatsNew.replace(
                /^[\u{2728}\u{1F3AF}\u{1F680}\u{21BA}\u{2B50}]+\s*/gu,
                '',
              )}
            </Button>
          </div>
        </div>
      </FadeRise>
      <div className="projects-welcome-art" aria-hidden="true">
        {showPortraits ? (
          <Portrait variant="e1" mode="hero" side="right" className="projects-welcome-portrait" />
        ) : (
          <img src={logoUrl} alt="" draggable={false} className="projects-welcome-logo" />
        )}
        <Sparkle className="projects-welcome-sparkle" variant="outline" size="lg" />
      </div>
    </section>
  );
}
