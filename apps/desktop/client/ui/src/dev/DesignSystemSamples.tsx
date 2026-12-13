import { useEffect, useRef, useState } from 'react';
import type { StreamTextEffect, ThemePaletteId } from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Select,
  Switch,
  Text,
  ToggleButton,
  makeStyles,
  tokens,
} from '../shared/components/fluent';
import { EmptyState } from '../shared/components/EmptyState';
import { NavIndicator } from '../shared/components/NavIndicator';
import { Portrait } from '../shared/components/Portrait';
import { useGlassPointer } from '../shared/components/useGlassPointer';
import {
  FadeRise,
  ScaleFade,
  Sparkle,
  StaggerGroup,
  useSparkleBurst,
} from '../shared/components/motion';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelFooter,
  PanelHeader,
  PanelLoading,
  PanelRow,
  PanelSection,
  PanelShell,
  PanelToolbar,
} from '../shared/components/panel';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
} from '../shared/components/settings/SettingsCard';
import { StreamEffectPreview } from '../shared/components/settings/VisualEffectsSection';
import { AgentAvatar } from '../features/agent-panel/AgentAvatar';
import type { AgentAvatarStatus } from '../features/agent-panel/agentAvatarStatus';
import { useAppStore } from '../shared/store/appStore';
import { useI18n } from '../shared/i18n/useI18n';

/**
 * 设计系统样板（09-29 UI 美化 R11.4，design-system.md §17）：在一屏里摆出共享表面、面板族、
 * 设置卡片、导航指示、动效、助手头像、出字特效与立绘，配合页首的主题与预设切换，逐组合核对
 * 3 预设 × 亮 / 暗。预设、透明、动画、立绘开关只改内存状态（不调 setter，不存偏好），离开样板
 * 时恢复原值。
 */

const PALETTES: ThemePaletteId[] = ['serene', 'sakura', 'skyline'];
const EFFECTS: StreamTextEffect[] = ['glow', 'ink', 'stardust', 'none'];
const AVATARS: AgentAvatarStatus[] = ['idle', 'thinking', 'awaiting', 'error'];
const NAV_ITEMS = ['home', 'document', 'search', 'settings'] as const;

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalL },
  bar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: tokens.spacingHorizontalM,
    padding: tokens.spacingHorizontalL,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground1,
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))',
    gap: tokens.spacingHorizontalXL,
    alignItems: 'start',
  },
  section: {
    minWidth: 0,
    padding: tokens.spacingHorizontalL,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground1,
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalM,
  },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: tokens.spacingHorizontalM },
  // 材质要有东西可透：强调色渐变 + 一行文字作底，表面样块压在文字上方。
  backdrop: {
    position: 'relative',
    minHeight: '220px',
    padding: tokens.spacingHorizontalL,
    borderRadius: tokens.borderRadiusMedium,
    overflow: 'hidden',
    backgroundImage:
      'linear-gradient(135deg, var(--accent), var(--accent-2, var(--accent-strong)))',
  },
  backdropText: {
    color: 'var(--on-accent)',
    fontSize: '22px',
    fontWeight: 600,
    lineHeight: 1.4,
    whiteSpace: 'nowrap',
    margin: 0,
  },
  tiles: {
    position: 'absolute',
    insetInline: tokens.spacingHorizontalL,
    bottom: tokens.spacingVerticalL,
    display: 'grid',
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    gap: tokens.spacingHorizontalS,
  },
  tile: {
    minHeight: '72px',
    padding: tokens.spacingHorizontalS,
    display: 'flex',
    alignItems: 'flex-end',
  },
  panelHost: { height: '320px', display: 'flex' },
  stateBox: {
    minHeight: '120px',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    border: `${tokens.strokeWidthThin} dashed ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
  },
  nav: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    width: '200px',
  },
  navH: { position: 'relative', display: 'flex', gap: '4px' },
  navItem: {
    justifyContent: 'flex-start',
    paddingLeft: '16px',
    '&[aria-current="page"]': { backgroundColor: tokens.colorSubtleBackgroundSelected },
  },
  motionStage: {
    minHeight: '112px',
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalS,
  },
  chip: {
    padding: '4px 10px',
    borderRadius: tokens.borderRadiusCircular,
    backgroundColor: 'var(--accent-soft)',
  },
  burstHost: { position: 'relative', display: 'inline-flex' },
  effect: {
    display: 'grid',
    gridTemplateColumns: '88px minmax(0, 1fr)',
    alignItems: 'center',
    gap: tokens.spacingHorizontalS,
  },
  portraitHost: { height: '240px', display: 'flex', justifyContent: 'flex-end' },
});

export function DesignSystemSamples() {
  const styles = useStyles();
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const palette = useAppStore((s) => s.themePalette ?? 'serene');
  const transparency = useAppStore((s) => s.transparencyEffects !== false);
  const animation = useAppStore((s) => s.animationEffects !== false);
  const portraits = useAppStore((s) => s.showPortraits !== false);
  const initial = useRef({
    themePalette: palette,
    transparencyEffects: transparency,
    animationEffects: animation,
    showPortraits: portraits,
  });
  useEffect(
    () => () => {
      useAppStore.setState(initial.current);
    },
    [],
  );

  return (
    <div className={styles.root}>
      <div className={styles.bar} role="group" aria-label={t('fluent.samples.ds.controls')}>
        {PALETTES.map((id) => (
          <ToggleButton
            key={id}
            checked={palette === id}
            onClick={() => useAppStore.setState({ themePalette: id })}
          >
            {t(`settings.palette_${id}`)}
          </ToggleButton>
        ))}
        <Switch
          label={t('settings.transparencyEffects')}
          checked={transparency}
          onChange={(_, data) => useAppStore.setState({ transparencyEffects: data.checked })}
        />
        <Switch
          label={t('settings.animationEffects')}
          checked={animation}
          onChange={(_, data) => useAppStore.setState({ animationEffects: data.checked })}
        />
        <Switch
          label={t('settings.showPortraits')}
          checked={portraits}
          onChange={(_, data) => useAppStore.setState({ showPortraits: data.checked })}
        />
      </div>
      <div className={styles.grid}>
        <SurfacesSample />
        <PanelSample />
        <PanelStatesSample />
        <SettingsSample />
        <NavSample />
        <MotionSample />
        <AgentSample />
        <section className={styles.section} aria-labelledby="ds-portrait">
          <Text as="h2" id="ds-portrait" size={500} weight="semibold">
            {t('fluent.samples.ds.portrait')}
          </Text>
          <div className={styles.portraitHost}>
            <Portrait variant="e1" mode="hero" side="right" />
          </div>
        </section>
      </div>
    </div>
  );
}

function SurfacesSample() {
  const styles = useStyles();
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const glass = useRef<HTMLDivElement>(null);
  useGlassPointer(glass);
  return (
    <section className={styles.section} aria-labelledby="ds-surfaces">
      <Text as="h2" id="ds-surfaces" size={500} weight="semibold">
        {t('fluent.samples.ds.surfaces')}
      </Text>
      <div className={styles.backdrop}>
        {[0, 1, 2, 3].map((i) => (
          <p key={i} className={styles.backdropText}>
            {t('fluent.samples.ds.backdropText')}
          </p>
        ))}
        <div className={styles.tiles}>
          <div className={`closure-layer ${styles.tile}`}>
            <Text size={200}>layer</Text>
          </div>
          <div className={`closure-card ${styles.tile}`}>
            <Text size={200}>card</Text>
          </div>
          <div className={`closure-acrylic ${styles.tile}`}>
            <Text size={200}>acrylic</Text>
          </div>
          <div ref={glass} className={`closure-glass closure-glass--interactive ${styles.tile}`}>
            <Text size={200}>glass</Text>
          </div>
        </div>
      </div>
    </section>
  );
}

function PanelSample() {
  const styles = useStyles();
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const [selected, setSelected] = useState('a');
  const noop = () => undefined;
  const rows = [
    { id: 'a', title: t('fluent.samples.material.two'), meta: '12' },
    {
      id: 'b',
      title: t('fluent.samples.material.one'),
      description: t('fluent.samples.material.oneSource'),
      meta: '3',
    },
    { id: 'c', title: t('fluent.samples.material.three') },
  ];
  return (
    <section className={styles.section} aria-labelledby="ds-panel">
      <Text as="h2" id="ds-panel" size={500} weight="semibold">
        {t('fluent.samples.ds.panel')}
      </Text>
      <div className={styles.panelHost}>
        <PanelShell surface="layer">
          <PanelHeader
            icon={<FluentIcon name="folder" />}
            title={t('fluent.samples.materials')}
            count={rows.length}
            titleAs="h3"
            actions={[
              {
                key: 'add',
                label: t('fluent.samples.ds.add'),
                icon: <FluentIcon name="add" />,
                onClick: noop,
              },
              {
                key: 'refresh',
                label: t('fluent.samples.ds.refresh'),
                icon: <FluentIcon name="refresh" />,
                onClick: noop,
              },
              {
                key: 'history',
                label: t('fluent.samples.ds.history'),
                icon: <FluentIcon name="history" />,
                onClick: noop,
                pressed: false,
              },
              {
                key: 'collapse',
                label: t('fluent.samples.ds.collapse'),
                icon: <FluentIcon name="chevronUp" />,
                onClick: noop,
              },
            ]}
          />
          <PanelToolbar>
            <Input
              size="small"
              contentBefore={<FluentIcon name="search" />}
              aria-label={t('fluent.samples.search')}
            />
          </PanelToolbar>
          <PanelBody>
            <PanelSection title={t('fluent.samples.fixture')} count={rows.length}>
              {rows.map((row, i) => (
                <PanelRow
                  key={row.id}
                  as="button"
                  icon={<FluentIcon name="document" />}
                  selected={selected === row.id}
                  description={row.description}
                  meta={row.meta}
                  compact={i === 2}
                  onClick={() => setSelected(row.id)}
                >
                  {row.title}
                </PanelRow>
              ))}
            </PanelSection>
          </PanelBody>
          <PanelFooter>
            <Text size={200}>{t('fluent.samples.ds.footer', { count: rows.length })}</Text>
          </PanelFooter>
        </PanelShell>
      </div>
    </section>
  );
}

function PanelStatesSample() {
  const styles = useStyles();
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const noop = () => undefined;
  return (
    <section className={styles.section} aria-labelledby="ds-states">
      <Text as="h2" id="ds-states" size={500} weight="semibold">
        {t('fluent.samples.ds.states')}
      </Text>
      <div className={styles.stateBox}>
        <PanelLoading rows={3} twoLine />
      </div>
      <div className={styles.stateBox}>
        <PanelEmpty
          iconName="folder"
          title={t('fluent.samples.ds.emptyTitle')}
          description={t('fluent.samples.ds.emptyBody')}
          primaryAction={{ label: t('fluent.samples.ds.add'), onClick: noop }}
        />
      </div>
      <div className={styles.stateBox}>
        <PanelEmpty decorated={false} iconName="search" title={t('fluent.samples.noResults')} />
      </div>
      <PanelError message={t('fluent.samples.ds.errorBody')} onRetry={noop} />
      <EmptyState
        title={t('fluent.samples.ds.emptyTitle')}
        description={t('fluent.samples.ds.emptyBody')}
        primaryAction={{ label: t('fluent.samples.ds.add'), onClick: noop }}
        secondaryAction={{ label: t('fluent.samples.ds.refresh'), onClick: noop }}
      />
    </section>
  );
}

function SettingsSample() {
  const styles = useStyles();
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const [on, setOn] = useState(true);
  const [choice, setChoice] = useState('standard');
  return (
    <section className={styles.section} aria-labelledby="ds-settings">
      <Text as="h2" id="ds-settings" size={500} weight="semibold">
        {t('fluent.samples.ds.settingsCards')}
      </Text>
      <div className="settings-page">
        <SettingsGroup
          title={t('fluent.samples.settings')}
          description={t('fluent.samples.notice')}
        >
          <SettingsCard
            icon={<FluentIcon name="sparkle" />}
            header={t('fluent.samples.ds.cardSwitch')}
            description={t('fluent.samples.ds.cardSwitchBody')}
            action={
              <Switch
                checked={on}
                onChange={(_, data) => setOn(data.checked)}
                aria-label={t('fluent.samples.ds.cardSwitch')}
              />
            }
          />
          <SettingsCard
            icon={<FluentIcon name="settings" />}
            header={t('fluent.samples.readingSurface')}
            layout="stacked"
            action={
              <Select
                value={choice}
                onChange={(_, data) => setChoice(data.value)}
                aria-label={t('fluent.samples.readingSurface')}
              >
                <option value="standard">{t('fluent.samples.standard')}</option>
                <option value="compact">{t('fluent.samples.compact')}</option>
              </Select>
            }
          />
          <SettingsExpander
            icon={<FluentIcon name="document" />}
            header={t('fluent.samples.ds.expander')}
            description={t('fluent.samples.ds.expanderBody')}
            defaultExpanded
          >
            <SettingsCard
              header={t('fluent.samples.ds.cardSwitch')}
              action={
                <Switch
                  checked={!on}
                  onChange={(_, data) => setOn(!data.checked)}
                  aria-label={t('fluent.samples.ds.expander')}
                />
              }
            />
          </SettingsExpander>
          <SettingsCard
            header={t('fluent.samples.ds.cardDisabled')}
            disabled
            action={<Switch disabled aria-label={t('fluent.samples.ds.cardDisabled')} />}
          />
        </SettingsGroup>
      </div>
    </section>
  );
}

function NavSample() {
  const styles = useStyles();
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const [current, setCurrent] = useState<(typeof NAV_ITEMS)[number]>('home');
  const [tab, setTab] = useState(0);
  return (
    <section className={styles.section} aria-labelledby="ds-nav">
      <Text as="h2" id="ds-nav" size={500} weight="semibold">
        {t('fluent.samples.ds.nav')}
      </Text>
      <nav className={styles.nav} aria-label={t('fluent.samples.ds.nav')}>
        {NAV_ITEMS.map((id) => (
          <Button
            key={id}
            appearance="subtle"
            className={styles.navItem}
            icon={<FluentIcon name={id} />}
            aria-current={current === id ? 'page' : undefined}
            onClick={() => setCurrent(id)}
          >
            {t(`fluent.samples.ds.nav_${id}`)}
          </Button>
        ))}
        <NavIndicator selector='[aria-current="page"]' selectionKey={current} />
      </nav>
      <div className={styles.navH} role="group" aria-label={t('fluent.samples.ds.tabs')}>
        {[0, 1, 2].map((i) => (
          <Button
            key={i}
            appearance="subtle"
            size="small"
            aria-current={tab === i ? 'true' : undefined}
            onClick={() => setTab(i)}
          >
            {t('fluent.samples.ds.tab', { n: i + 1 })}
          </Button>
        ))}
        <NavIndicator
          orientation="horizontal"
          length="fill"
          selector='[aria-current="true"]'
          selectionKey={tab}
        />
      </div>
    </section>
  );
}

function MotionSample() {
  const styles = useStyles();
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const [round, setRound] = useState(0);
  const { burst, node } = useSparkleBurst();
  const chips = ['✦', '一', '二', '三', '四', '五'];
  return (
    <section className={styles.section} aria-labelledby="ds-motion">
      <Text as="h2" id="ds-motion" size={500} weight="semibold">
        {t('fluent.samples.ds.motion')}
      </Text>
      <div className={styles.row}>
        <Button icon={<FluentIcon name="refresh" />} onClick={() => setRound((r) => r + 1)}>
          {t('fluent.samples.ds.replay')}
        </Button>
        <span className={styles.burstHost}>
          <Button appearance="primary" icon={<FluentIcon name="send" />} onClick={burst}>
            {t('fluent.samples.ds.burst')}
          </Button>
          {node}
        </span>
      </div>
      <div className={styles.motionStage} key={round}>
        <FadeRise>
          <Text>FadeRise</Text>
        </FadeRise>
        <ScaleFade>
          <Text>ScaleFade</Text>
        </ScaleFade>
        <div className={styles.row}>
          <StaggerGroup>
            {chips.map((chip) => (
              <span key={chip} className={styles.chip}>
                {chip}
              </span>
            ))}
          </StaggerGroup>
        </div>
      </div>
      <div className={styles.row} aria-hidden="true">
        <Sparkle variant="filled" size="xl" />
        <Sparkle variant="outline" size="lg" />
        <Sparkle variant="filled" size="md" tone="accent" />
      </div>
    </section>
  );
}

function AgentSample() {
  const styles = useStyles();
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  return (
    <section className={styles.section} aria-labelledby="ds-agent">
      <Text as="h2" id="ds-agent" size={500} weight="semibold">
        {t('fluent.samples.ds.agent')}
      </Text>
      <div className={styles.row}>
        {AVATARS.map((status) => (
          <AgentAvatar key={status} status={status} size="lg" />
        ))}
        <AgentAvatar status="thinking" size="lg" breathing />
      </div>
      {EFFECTS.map((effect) => (
        <div key={effect} className={styles.effect}>
          <Text size={200}>{t(`settings.streamEffect_${effect}`)}</Text>
          <StreamEffectPreview effect={effect} sample={t('settings.streamEffectSample')} />
        </div>
      ))}
    </section>
  );
}
