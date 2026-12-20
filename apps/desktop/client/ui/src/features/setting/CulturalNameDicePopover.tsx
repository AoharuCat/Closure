import { useCallback, useEffect, useRef, useState } from 'react';
import type { NameCultureFamily, SettingCulturalNameCardType } from '@closure/shared-contracts';
import { callDesktop } from '../../shared/api/callDesktop';
import {
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Spinner,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export type CulturalNameCardType = Extract<
  SettingCulturalNameCardType,
  'character' | 'location' | 'organization'
>;

export interface CulturalNameDicePopoverProps {
  cardType: CulturalNameCardType;
  projectPath?: string;
  onSelectName: (name: string) => void;
}

const CULTURE_OPTIONS: readonly { value: NameCultureFamily; labelKey: string }[] = [
  'cn_classical',
  'cn_wuxia',
  'west_latin',
  'west_nordic',
  'jp_classical',
  'fantasy_neutral',
].map((value) => ({
  value: value as NameCultureFamily,
  labelKey: `settingPage.naming.culture.${value}`,
}));

const CANDIDATE_COUNT = 6;
const SURFACE_STYLE = {
  width: 268,
  maxWidth: 'min(268px, calc(100vw - 24px))',
  padding: 'var(--space-sm, 10px)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--space-xs, 8px)',
} as const;
const TOP_ROW_STYLE = {
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--space-xs, 8px)',
} as const;
const GRID_STYLE = {
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: 'var(--space-xs, 6px)',
} as const;
const CANDIDATE_BTN_STYLE = {
  borderRadius: 'var(--radius-sm, 4px)',
  justifyContent: 'flex-start',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const;
const HINT_STYLE = { fontSize: 12, color: 'var(--on-surface-variant)' } as const;

function makeNextSeed(round: number): string {
  return `ui-${Date.now().toString(36)}-${round}-${Math.floor(Math.random() * 0xfffff).toString(36)}`;
}

export function CulturalNameDicePopover({
  cardType,
  projectPath,
  onSelectName,
}: CulturalNameDicePopoverProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [open, setOpen] = useState(false);
  const [culture, setCulture] = useState<NameCultureFamily>('cn_classical');
  const [candidates, setCandidates] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const seedRoundRef = useRef(0);

  const loadNames = useCallback(
    async (nextCulture: NameCultureFamily, seed: string) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await callDesktop('setting', 'generateCulturalNames', {
          ...(projectPath ? { projectPath } : {}),
          culture: nextCulture,
          cardType,
          count: CANDIDATE_COUNT,
          seed,
        });
        if (seq !== requestSeqRef.current) return;
        const nextNames = Array.isArray(res?.candidates)
          ? res.candidates
              .map((item) => (typeof item?.name === 'string' ? item.name.trim() : ''))
              .filter(Boolean)
          : [];
        setCandidates(nextNames);
      } catch {
        if (seq !== requestSeqRef.current) return;
        setCandidates([]);
        setErrorMsg(t('settingPage.naming.failed'));
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [cardType, projectPath, t],
  );

  useEffect(() => {
    if (!open) return;
    seedRoundRef.current += 1;
    void loadNames(culture, makeNextSeed(seedRoundRef.current));
  }, [open, culture, loadNames]);

  useEffect(
    () => () => {
      requestSeqRef.current += 1;
    },
    [],
  );

  const handleReroll = () => {
    seedRoundRef.current += 1;
    void loadNames(culture, makeNextSeed(seedRoundRef.current));
  };

  const handleSelectCandidate = (name: string) => {
    onSelectName(name);
    setOpen(false);
  };

  return (
    <Popover
      trapFocus
      positioning="below-end"
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="sparkle" />}
          aria-label={t('settingPage.naming.randomTriggerLabel')}
          title={t('settingPage.naming.randomTriggerHint')}
          data-testid="card-random-name-btn"
        />
      </PopoverTrigger>
      <PopoverSurface data-testid="card-random-name-popover" style={SURFACE_STYLE}>
        <div style={TOP_ROW_STYLE}>
          <Select
            size="small"
            aria-label={t('settingPage.naming.cultureLabel')}
            data-testid="card-random-name-culture"
            value={culture}
            onChange={(e) => setCulture(e.target.value as NameCultureFamily)}
            style={{ flex: '1 1 auto', minWidth: 0 }}
          >
            {CULTURE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.labelKey)}
              </option>
            ))}
          </Select>
          <Button
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="refresh" />}
            disabled={loading}
            data-testid="card-random-name-refresh"
            onClick={handleReroll}
          >
            {t('settingPage.naming.refresh')}
          </Button>
        </div>

        {errorMsg ? (
          <InlineNotice intent="warning" compact animated={false}>
            {errorMsg}
          </InlineNotice>
        ) : loading ? (
          <div style={{ ...TOP_ROW_STYLE, ...HINT_STYLE, padding: 'var(--space-xs, 8px) 0' }}>
            <Spinner size="extra-tiny" />
            <span>{t('settingPage.naming.loading')}</span>
          </div>
        ) : candidates.length === 0 ? (
          <div style={{ ...HINT_STYLE, padding: 'var(--space-xs, 8px) 0' }}>
            {t('settingPage.naming.empty')}
          </div>
        ) : (
          <div data-testid="card-random-name-grid" style={GRID_STYLE}>
            {candidates.map((name) => (
              <Button
                key={name}
                appearance="outline"
                size="small"
                data-testid="card-random-name-candidate"
                onClick={() => handleSelectCandidate(name)}
                style={CANDIDATE_BTN_STYLE}
                title={name}
              >
                {name}
              </Button>
            ))}
          </div>
        )}

        <div style={{ fontSize: 11, lineHeight: 1.4, color: 'var(--on-surface-variant)' }}>
          {t('settingPage.naming.footerHint')}
        </div>
      </PopoverSurface>
    </Popover>
  );
}
