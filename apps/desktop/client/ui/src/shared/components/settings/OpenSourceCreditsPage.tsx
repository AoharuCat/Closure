import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Button,
  FluentIcon,
  Input,
  Spinner,
  Tab,
  TabList,
} from '../fluent';
import { EmptyState } from '../EmptyState';
import { FadeRise, useReducedMotion } from '../motion';
import { openExternalLink } from '../../api/usagePanel';
import {
  getCachedOpenSourceCreditsInventory,
  loadOpenSourceCreditsInventory,
  type OpenSourceCreditsInventory,
} from '../../api/credits';
import { referenceCredits } from '../../data/referenceCredits';
import { FontLicenseNotices, hasFontLicenseMatch } from './FontLicenseNotices';
import { SettingsGroup, SettingsPageHeader } from './SettingsCard';
import { CreditLicenseTexts, type CreditProject } from './CreditLicenseTexts';
import closureLicense from '../../../../../../../../LICENSE?raw';
import closureNotice from '../../../../../../../../NOTICE?raw';
import { FieldError, InlineNotice } from '../feedback';

type Scope = 'all' | 'runtime' | 'development' | 'references' | 'resources';
const PAGE_SIZE = 40;
const SCOPES: Scope[] = ['all', 'runtime', 'development', 'references', 'resources'];

function searchPriority(project: CreditProject, query: string): number {
  const name = project.name.toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  return name.includes(query) ? 2 : 3;
}

export default function OpenSourceCreditsPage({
  t,
  onBack,
}: {
  t: (key: string) => string;
  onBack: () => void;
}) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<Scope>('all');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [mountedKeys, setMountedKeys] = useState<Set<string>>(() => new Set());
  const [inventory, setInventory] = useState<OpenSourceCreditsInventory | null>(() =>
    getCachedOpenSourceCreditsInventory(),
  );
  const [inventoryError, setInventoryError] = useState(false);
  const [inventoryAttempt, setInventoryAttempt] = useState(0);
  const backRef = useRef<HTMLButtonElement>(null);
  const reducedMotion = useReducedMotion();
  useLayoutEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const cached = getCachedOpenSourceCreditsInventory();
    if (cached) {
      setInventory(cached);
      setInventoryError(false);
      return;
    }
    let active = true;
    setInventoryError(false);
    void loadOpenSourceCreditsInventory()
      .then((loaded) => {
        if (!active) return;
        if (loaded) {
          setInventory(loaded);
        } else {
          setInventoryError(true);
        }
      })
      .catch(() => {
        if (active) setInventoryError(true);
      });
    return () => {
      active = false;
    };
  }, [inventoryAttempt]);
  const search = query.trim().toLowerCase();
  const references = referenceCredits.filter(
    (project) =>
      (scope === 'all' || scope === 'references') &&
      `${project.name} ${project.version} ${project.license} ${t(project.descriptionKey)}`
        .toLowerCase()
        .includes(search),
  );
  const showPackagesScope = scope === 'all' || scope === 'runtime' || scope === 'development';
  const inventoryLoading = showPackagesScope && !inventory && !inventoryError;
  const packages = ((inventory?.packages ?? []) as CreditProject[]).filter(
    (project) =>
      (scope === 'all' || scope === project.scope) &&
      `${project.name} ${project.version} ${project.license}`.toLowerCase().includes(search),
  );
  // A project's exact name should remain on the first page even when many
  // related packages contain it (for example React and the Fluent React suite).
  if (search) packages.sort((a, b) => searchPriority(a, search) - searchPriority(b, search));
  const showResources = scope === 'all' || scope === 'resources';
  const showFonts = showResources && hasFontLicenseMatch(search);
  const showArtwork =
    showResources &&
    (!search ||
      `${t('settings.creditsArtwork')} ${t('settings.aboutArtworkNotice')}`
        .toLowerCase()
        .includes(search));
  const showAppLicense =
    showResources && (!search || 'closure agpl-3.0-or-later notice'.includes(search));
  const resetList = () => {
    setLimit(PAGE_SIZE);
    setExpanded([]);
    setMountedKeys(new Set());
  };
  const handleAccordionToggle = (openItems: string[]) => {
    setExpanded(openItems);
    setMountedKeys((prev) => {
      if (openItems.every((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of openItems) next.add(id);
      return next;
    });
  };
  const licenseLabel = (project: CreditProject) =>
    project.license && project.license !== 'UNKNOWN'
      ? project.license
      : t(
          project.noticeBundle || project.notices.length
            ? 'settings.creditsLicenseInNotice'
            : 'settings.creditsUnknownLicense',
        );

  return (
    <FadeRise distance={4}>
      <div className="settings-page credits-page">
        <Button
          ref={backRef}
          appearance="subtle"
          className="credits-back"
          icon={<FluentIcon name="back" />}
          onClick={onBack}
        >
          {t('settings.creditsBack')}
        </Button>
        <SettingsPageHeader
          title={t('settings.creditsTitle')}
          description={t('settings.creditsThanks')}
        />
        <div className="credits-tools">
          <Input
            value={query}
            aria-label={t('settings.creditsSearch')}
            placeholder={t('settings.creditsSearch')}
            contentBefore={<FluentIcon name="search" />}
            contentAfter={
              query ? (
                <Button
                  appearance="transparent"
                  size="small"
                  icon={<FluentIcon name="close" />}
                  aria-label={t('settings.creditsClear')}
                  onClick={() => {
                    setQuery('');
                    resetList();
                  }}
                />
              ) : undefined
            }
            onChange={(_, data) => {
              setQuery(data.value);
              resetList();
            }}
          />
          <TabList
            selectedValue={scope}
            size="small"
            onTabSelect={(_, data) => {
              setScope(data.value as Scope);
              resetList();
            }}
          >
            {SCOPES.map((value) => (
              <Tab key={value} value={value}>
                {t(`settings.creditsScope_${value}`)}
              </Tab>
            ))}
          </TabList>
        </div>
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="credits-summary"
          role="status"
        >
          {t('settings.creditsScopeNote')}
        </InlineNotice>
        {references.length > 0 && (
          <SettingsGroup
            title={t('settings.creditsScope_references')}
            description={t('settings.creditsReferencesNote')}
          >
            <Accordion
              collapsible
              openItems={expanded}
              onToggle={(_, data) => handleAccordionToggle(data.openItems.map(String))}
            >
              {references.map((project) => (
                <AccordionItem key={project.id} value={project.id} className="credits-project">
                  <AccordionHeader className="credits-project-header">
                    <span className="credits-project-name">
                      {project.name}
                      <span className="credits-version">{project.version}</span>
                    </span>
                    <span className="credits-license">{project.license}</span>
                  </AccordionHeader>
                  <AccordionPanel
                    collapseMotion={reducedMotion ? { duration: 0, exitDuration: 0 } : undefined}
                  >
                    {mountedKeys.has(project.id) && (
                      <div className="credits-project-details">
                        <p className="credits-summary">{t(project.descriptionKey)}</p>
                        {!project.historicalVersionKnown && (
                          <p className="credits-summary">
                            {t('settings.creditsReferenceUnpinned')}
                          </p>
                        )}
                        <div className="credits-project-actions">
                          <Button
                            appearance="subtle"
                            size="small"
                            icon={<FluentIcon name="openInNew" />}
                            onClick={() => openExternalLink(project.sourceUrl)}
                          >
                            {t('settings.creditsSource')}
                          </Button>
                        </div>
                        <CreditLicenseTexts project={project} t={t} />
                      </div>
                    )}
                  </AccordionPanel>
                </AccordionItem>
              ))}
            </Accordion>
          </SettingsGroup>
        )}
        {inventoryLoading && (
          <SettingsGroup title={t('settings.creditsPackages')}>
            <Spinner size="small" label={t('settings.creditsLoading')} />
          </SettingsGroup>
        )}
        {showPackagesScope && !inventory && inventoryError && (
          <SettingsGroup title={t('settings.creditsPackages')}>
            <FieldError className="credits-load-error" role="alert">
              <p>{t('settings.creditsLoadError')}</p>
              <Button onClick={() => setInventoryAttempt((value) => value + 1)}>
                {t('settings.creditsRetry')}
              </Button>
            </FieldError>
          </SettingsGroup>
        )}
        {packages.length > 0 && (
          <SettingsGroup
            title={t('settings.creditsPackages')}
            actions={<span className="credits-count">{packages.length}</span>}
          >
            <Accordion
              collapsible
              openItems={expanded}
              onToggle={(_, data) => handleAccordionToggle(data.openItems.map(String))}
            >
              {packages.slice(0, limit).map((project) => (
                <AccordionItem key={project.id} value={project.id} className="credits-project">
                  <AccordionHeader className="credits-project-header">
                    <span className="credits-project-name">
                      {project.name}
                      <span className="credits-version">{project.version}</span>
                    </span>
                    <span className="credits-license">{licenseLabel(project)}</span>
                  </AccordionHeader>
                  <AccordionPanel
                    collapseMotion={reducedMotion ? { duration: 0, exitDuration: 0 } : undefined}
                  >
                    {mountedKeys.has(project.id) && (
                      <div className="credits-project-details">
                        <div className="credits-project-actions">
                          <span className="credits-summary">
                            {t(`settings.creditsScope_${project.scope}`)}
                          </span>
                          {project.sourceUrl?.startsWith('https://') ? (
                            <Button
                              appearance="subtle"
                              size="small"
                              icon={<FluentIcon name="openInNew" />}
                              onClick={() => openExternalLink(project.sourceUrl!)}
                            >
                              {t('settings.creditsSource')}
                            </Button>
                          ) : (
                            project.sourceUrl && (
                              <span
                                className="credits-source-url"
                                title={t('settings.creditsSource')}
                              >
                                {project.sourceUrl}
                              </span>
                            )
                          )}
                        </div>
                        <CreditLicenseTexts project={project} t={t} />
                      </div>
                    )}
                  </AccordionPanel>
                </AccordionItem>
              ))}
            </Accordion>
            {packages.length > limit && (
              <Button
                appearance="secondary"
                className="credits-more"
                onClick={() => setLimit((value) => value + PAGE_SIZE)}
              >
                {t('settings.creditsLoadMore')}
              </Button>
            )}
          </SettingsGroup>
        )}
        {showFonts && (
          <SettingsGroup title={t('settings.aboutFontLicenses')}>
            <FontLicenseNotices t={t} query={search} />
          </SettingsGroup>
        )}
        {showAppLicense && (
          <SettingsGroup title={t('settings.creditsAppLicense')}>
            <Accordion collapsible>
              <AccordionItem value="closure-license">
                <AccordionHeader size="small">Closure · LICENSE / NOTICE</AccordionHeader>
                <AccordionPanel
                  collapseMotion={reducedMotion ? { duration: 0, exitDuration: 0 } : undefined}
                >
                  <pre
                    className="font-license-text"
                    role="region"
                    tabIndex={0}
                    aria-label={t('settings.creditsAppLicense')}
                  >
                    {closureNotice}
                    {'\n\n'}
                    {closureLicense}
                  </pre>
                </AccordionPanel>
              </AccordionItem>
            </Accordion>
          </SettingsGroup>
        )}
        {showArtwork && (
          <SettingsGroup title={t('settings.creditsArtwork')}>
            <p className="credits-summary">{t('settings.aboutArtworkNotice')}</p>
            <p className="credits-summary">{t('settings.creditsArtworkScope')}</p>
          </SettingsGroup>
        )}
        {!inventoryLoading &&
          !(showPackagesScope && !inventory && inventoryError) &&
          !packages.length &&
          !references.length &&
          !showFonts &&
          !showArtwork &&
          !showAppLicense && (
            <EmptyState
              iconName="search"
              decorated={false}
              size="compact"
              title={t('settings.creditsEmpty')}
              description={t('settings.creditsEmptyHint')}
            />
          )}
      </div>
    </FadeRise>
  );
}
