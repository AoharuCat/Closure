import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Button,
  FluentIcon,
} from '../fluent';
import { useReducedMotion } from '../motion';
import { openExternalLink } from '../../api/usagePanel';
import googleSansLicense from '../../../../../../../../LICENSES/fonts/GoogleSans-OFL.txt?raw';
import notoSansLicense from '../../../../../../../../LICENSES/fonts/NotoSansSC-OFL.txt?raw';
import googleSansCodeLicense from '../../../../../../../../LICENSES/fonts/GoogleSansCode-OFL.txt?raw';
import googleSansTrademarks from '../../../../../../../../LICENSES/fonts/GoogleSans-TRADEMARKS.txt?raw';
import fontCopyrights from '../../../../../../../../LICENSES/fonts/FONT-NOTICES.txt?raw';

const FONT_NOTICES = [
  {
    family: 'Google Sans',
    version: '14.000',
    source: 'https://github.com/googlefonts/googlesans',
    text: `${googleSansLicense}\n\n${googleSansTrademarks}`,
  },
  {
    family: 'Noto Sans SC',
    version: '2.004',
    source: 'https://github.com/notofonts/noto-cjk',
    text: notoSansLicense,
  },
  {
    family: 'Google Sans Code',
    version: '7.001',
    source: 'https://github.com/googlefonts/googlesans-code',
    text: googleSansCodeLicense,
  },
];

function matchingFonts(query: string) {
  return FONT_NOTICES.filter(({ family, version }) =>
    `${family} ${version} sil ofl 1.1 fonts 字体`.toLowerCase().includes(query),
  );
}

export function hasFontLicenseMatch(query: string): boolean {
  return matchingFonts(query).length > 0;
}

/** The same full notices shipped with the app, readable without a network. */
export function FontLicenseNotices({
  t,
  query = '',
}: {
  t: (key: string) => string;
  query?: string;
}) {
  const reducedMotion = useReducedMotion();
  return (
    <Accordion collapsible>
      <AccordionItem value="copyrights">
        <AccordionHeader size="small">{t('settings.aboutFontCopyrights')}</AccordionHeader>
        <AccordionPanel
          collapseMotion={reducedMotion ? { duration: 0, exitDuration: 0 } : undefined}
        >
          <pre
            className="font-license-text"
            role="region"
            tabIndex={0}
            aria-label={t('settings.aboutFontCopyrights')}
          >
            {fontCopyrights}
          </pre>
        </AccordionPanel>
      </AccordionItem>
      {matchingFonts(query).map(({ family, version, source, text }) => (
        <AccordionItem key={family} value={family}>
          <AccordionHeader size="small">
            {family} · {version}
          </AccordionHeader>
          <AccordionPanel
            collapseMotion={reducedMotion ? { duration: 0, exitDuration: 0 } : undefined}
          >
            <Button
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="openInNew" />}
              onClick={() => openExternalLink(source)}
            >
              {t('settings.creditsSource')}
            </Button>
            <pre
              className="font-license-text"
              role="region"
              tabIndex={0}
              aria-label={`${family} · SIL OFL 1.1`}
            >
              {text}
            </pre>
          </AccordionPanel>
        </AccordionItem>
      ))}
    </Accordion>
  );
}
