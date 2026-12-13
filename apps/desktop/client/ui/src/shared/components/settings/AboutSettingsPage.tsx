import { Button, FluentIcon, MessageBar, MessageBarBody, MessageBarTitle } from '../fluent';
import { useAppStore } from '../../store/appStore';
import { Portrait, usePortraitsEnabled } from '../Portrait';
import { SettingsGroup, SettingsPageHeader } from './SettingsCard';
import { OpenSourceCredits } from './OpenSourceCredits';
import { useAboutCredits } from './useAboutCredits';
import logoUrl from '../../../assets/logo.png';
import { openExternalLink } from '../../api/usagePanel';
import { useTourStore } from '../../../features/tour/tourStore';
import { getTourCopy } from '../../../features/tour/tourSteps';
import '../../../features/tour/SpotlightTourOverlay.css';

// 08-28 快速发布回填：GitHub 公仓 AoharuCat/Closure 上线，外部链接恢复跳转。
const HOMEPAGE_URL = 'https://github.com/AoharuCat/Closure';
const WEBSITE_URL = 'https://aoharucat.github.io/Closure/';
const DEVELOPER_URL = 'https://github.com/AoharuCat';
const FEEDBACK_URL = 'https://github.com/AoharuCat/Closure/issues';
const QQ_GROUP = '1106823246';
const QQ_GROUP_URL = 'https://qm.qq.com/q/KyuKFfXhmO';

type Props = {
  t: (key: string) => string;
  appVersion: string;
  onCheckForUpdate: () => void;
};

/** Strip protocol for display (https://github.com/foo/bar → github.com/foo/bar). */
function displayUrl(url: string): string {
  return url.replace(/^https?:\/\//, '');
}

export function AboutSettingsPage({ t, appVersion, onCheckForUpdate }: Props) {
  const showPortraits = usePortraitsEnabled();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const copy = getTourCopy(resolvedLocale);
  const { creditsOpen, entryRef, openCredits, closeCredits } = useAboutCredits();
  const comingSoon = t('settings.aboutComingSoon');

  if (creditsOpen) return <OpenSourceCredits t={t} onBack={closeCredits} />;

  return (
    <div className="settings-page about-page">
      <SettingsPageHeader title={t('settings.about')} />

      {/* 品牌卡：左文案，右精英二立绘（R12，design-system §6.1：宿主给尺寸）；关闭立绘时
          退回原 logo，布局不塌。立绘所在屏不再放星芒。 */}
      <header
        className={`about-hero${showPortraits ? ' about-hero--portrait' : ' about-hero--logo'}`}
      >
        <div className="about-hero-text">
          <div className="about-brand">
            <span className="about-name">Closure</span>
            {appVersion && <span className="about-version">v{appVersion}</span>}
          </div>
          <p className="about-tagline">{t('settings.aboutTagline')}</p>
          <Button appearance="secondary" onClick={onCheckForUpdate}>
            {t('topbar.checkForUpdate')}
          </Button>
        </div>
        <div className="about-hero-art" aria-hidden="true">
          {showPortraits ? (
            <Portrait variant="e2" mode="hero" side="right" className="about-portrait" />
          ) : (
            <div className="about-logo">
              <img src={logoUrl} alt="" draggable={false} />
            </div>
          )}
        </div>
      </header>

      <div className="about-onboarding-actions">
        <Button
          appearance="secondary"
          onClick={() => {
            useAppStore.getState().setSettingsDialogOpen(false);
            useAppStore.getState().setAboutDialogOpen(false);
            useAppStore.getState().reopenFullOnboarding();
          }}
          data-testid="about-reopen-wizard-btn"
        >
          {copy.aboutReopenWizard}
        </Button>
        <Button
          appearance="secondary"
          onClick={() => {
            useAppStore.getState().setSettingsDialogOpen(false);
            useAppStore.getState().setAboutDialogOpen(false);
            useAppStore.getState().openWhatsNewGuide();
          }}
          data-testid="about-open-whats-new-btn"
        >
          {copy.aboutOpenWhatsNew}
        </Button>
        <Button
          appearance="secondary"
          data-testid="about-open-showcase-tour-btn"
          onClick={() => {
            useAppStore.getState().setSettingsDialogOpen(false);
            useAppStore.getState().setAboutDialogOpen(false);
            void useTourStore.getState().openShowcaseAndStartTour();
          }}
        >
          {copy.aboutOpenShowcaseTour}
        </Button>
      </div>
      <MessageBar intent="info" layout="multiline" data-testid="about-experimental-notice">
        <MessageBarBody>
          <MessageBarTitle>{t('settings.aboutExperimentalTitle')}</MessageBarTitle>
          {t('settings.aboutExperimentalNotice')}
        </MessageBarBody>
      </MessageBar>

      <SettingsGroup title={t('settings.aboutLinks')}>
        <div className="about-links">
          <Button
            type="button"
            className="about-link-card"
            disabled={!HOMEPAGE_URL}
            onClick={() => HOMEPAGE_URL && openExternalLink(HOMEPAGE_URL)}
          >
            <span className="about-link-icon">
              <FluentIcon name="home" />
            </span>
            <span className="about-link-text">
              <span className="about-link-label">{t('settings.aboutHomepage')}</span>
              <span className="about-link-value">
                {HOMEPAGE_URL ? displayUrl(HOMEPAGE_URL) : comingSoon}
              </span>
            </span>
            <span className="about-link-action">
              <FluentIcon name="openInNew" />
            </span>
          </Button>

          <Button
            type="button"
            className="about-link-card"
            disabled={!WEBSITE_URL}
            onClick={() => WEBSITE_URL && openExternalLink(WEBSITE_URL)}
            data-testid="about-website-link"
          >
            <span className="about-link-icon">
              <FluentIcon name="globe" />
            </span>
            <span className="about-link-text">
              <span className="about-link-label">{t('settings.aboutWebsite')}</span>
              <span className="about-link-value">
                {WEBSITE_URL ? displayUrl(WEBSITE_URL) : comingSoon}
              </span>
            </span>
            <span className="about-link-action">
              <FluentIcon name="openInNew" />
            </span>
          </Button>

          <Button
            type="button"
            className="about-link-card"
            disabled={!DEVELOPER_URL}
            onClick={() => DEVELOPER_URL && openExternalLink(DEVELOPER_URL)}
          >
            <span className="about-link-icon">
              <FluentIcon name="code" />
            </span>
            <span className="about-link-text">
              <span className="about-link-label">{t('settings.aboutDeveloper')}</span>
              <span className="about-link-value">
                {DEVELOPER_URL ? displayUrl(DEVELOPER_URL) : comingSoon}
              </span>
            </span>
            <span className="about-link-action">
              <FluentIcon name="openInNew" />
            </span>
          </Button>

          <Button
            type="button"
            className="about-link-card"
            disabled={!FEEDBACK_URL}
            onClick={() => FEEDBACK_URL && openExternalLink(FEEDBACK_URL)}
          >
            <span className="about-link-icon">
              <FluentIcon name="chat" />
            </span>
            <span className="about-link-text">
              <span className="about-link-label">{t('settings.aboutFeedback')}</span>
              <span className="about-link-value">
                {FEEDBACK_URL ? t('settings.aboutFeedbackValue') : comingSoon}
              </span>
            </span>
            <span className="about-link-action">
              <FluentIcon name="openInNew" />
            </span>
          </Button>

          <Button
            type="button"
            className="about-link-card"
            onClick={() => openExternalLink(QQ_GROUP_URL)}
            title={t('settings.aboutQQGroupOpen')}
          >
            <span className="about-link-icon">
              <FluentIcon name="people" />
            </span>
            <span className="about-link-text">
              <span className="about-link-label">{t('settings.aboutQQGroup')}</span>
              <span className="about-link-value">{QQ_GROUP || comingSoon}</span>
            </span>
            <span className="about-link-action">
              <FluentIcon name="openInNew" />
            </span>
          </Button>
        </div>
      </SettingsGroup>

      <SettingsGroup>
        <div className="about-links about-links--single">
          <Button ref={entryRef} className="about-link-card" onClick={openCredits}>
            <span className="about-link-icon">
              <FluentIcon name="code" />
            </span>
            <span className="about-link-text">
              <span className="about-link-label">{t('settings.creditsTitle')}</span>
              <span className="about-link-value">{t('settings.creditsEntryDescription')}</span>
            </span>
            <span className="about-link-action">
              <FluentIcon name="chevronRight" />
            </span>
          </Button>
        </div>
      </SettingsGroup>

      <div className="about-notices">
        <p className="about-license">{t('settings.aboutLicenseNotice')}</p>
        {/* R12.5：立绘版权声明一行（无论立绘开关，素材随应用分发即须注明）。 */}
        <p className="about-license about-artwork-notice">{t('settings.aboutArtworkNotice')}</p>
      </div>
    </div>
  );
}
