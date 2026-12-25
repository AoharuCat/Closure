import { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Dropdown,
  Field,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Option,
  Switch,
  Tab,
  TabList,
  Text,
  Composer,
  controlSize,
  makeStyles,
  tokens,
  useRestoreFocusTarget,
  type ControlDensity,
} from '../shared/components/fluent';
import { ConfirmDialog } from '../shared/components/ConfirmDialog';
import { ContextMenu } from '../shared/components/ContextMenu';
import { Toast } from '../shared/components/Toast';
import { useAppStore } from '../shared/store/appStore';
import { useConfirmStore } from '../shared/store/confirmStore';
import { useToastStore } from '../shared/store/toastStore';
import { useI18n } from '../shared/i18n/useI18n';
import { DesignSystemSamples } from './DesignSystemSamples';
import { InlineNotice } from '../shared/components/feedback';

const useStyles = makeStyles({
  page: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    padding: tokens.spacingHorizontalXXL,
    backgroundColor: tokens.colorNeutralBackground2,
    color: tokens.colorNeutralForeground1,
  },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: tokens.spacingHorizontalM,
    minWidth: 0,
    padding: tokens.spacingHorizontalL,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground1,
    marginBottom: tokens.spacingVerticalL,
  },
  title: { flex: '1 1 280px', minWidth: 0 },
  settingsTrigger: { alignSelf: 'flex-start' },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))',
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
  dialog: { width: '520px' },
  fields: {
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalL,
    paddingBlock: tokens.spacingVerticalM,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalXS,
    padding: 0,
    margin: 0,
    listStyleType: 'none',
  },
  row: {
    display: 'flex',
    gap: tokens.spacingHorizontalS,
    alignItems: 'start',
    paddingBlock: tokens.spacingVerticalS,
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    minWidth: 0,
  },
  rowText: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' },
  detail: {
    padding: tokens.spacingHorizontalM,
    backgroundColor: tokens.colorNeutralBackground2,
    borderRadius: tokens.borderRadiusMedium,
    overflowWrap: 'anywhere',
  },
  message: {
    fontFamily: 'var(--reading-font-family)',
    fontSize: 'var(--ui-message-size)',
    lineHeight: 'var(--ui-message-line-height)',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  controls: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: tokens.spacingHorizontalS,
    alignItems: 'center',
  },
  narrow: { maxWidth: '400px', width: '100%' },
});

/** Isolated component fixtures, loaded only by the explicit DEV URL. No IPC or project writes. */
export default function FluentSamples() {
  const styles = useStyles();
  const locale = useAppStore((s) => s.resolvedLocale);
  const theme = useAppStore((s) => s.theme);
  const { t } = useI18n(locale);
  const initialTheme = useRef(theme);
  const [density, setDensity] = useState<ControlDensity>('standard');
  const [wallpaper, setWallpaper] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState('discuss');
  const [submitted, setSubmitted] = useState('');
  const [pointerMenu, setPointerMenu] = useState<{ x: number; y: number } | null>(null);
  const [view, setView] = useState<'fluent' | 'design'>('fluent');
  const size = controlSize[density];
  useEffect(
    () => () => {
      useAppStore.setState({ theme: initialTheme.current });
    },
    [],
  );

  const fixtures = ['one', 'two', 'three'].map((id) => ({
    id,
    title: t(`fluent.samples.material.${id}`),
    source: t(`fluent.samples.material.${id}Source`),
  }));
  const items = fixtures.filter((item) =>
    `${item.title} ${item.source}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );

  return (
    <main
      className={styles.page}
      onContextMenu={(event) => {
        event.preventDefault();
        setPointerMenu({ x: event.clientX, y: event.clientY });
      }}
      style={
        wallpaper
          ? {
              backgroundImage: `repeating-linear-gradient(135deg, ${tokens.colorNeutralBackground1} 0 48px, ${tokens.colorNeutralForeground1} 48px 96px)`,
            }
          : undefined
      }
    >
      <header className={styles.header}>
        <div className={styles.title}>
          <Text as="h1" block size={600} weight="semibold">
            {t('fluent.samples.title')}
          </Text>
          <Text as="p" block>
            {t('fluent.samples.notice')}
          </Text>
        </div>
        <Field label={t('settings.theme')}>
          <Dropdown
            value={t(`settings.theme${theme[0].toUpperCase()}${theme.slice(1)}`)}
            selectedOptions={[theme]}
            onOptionSelect={(_, data) => {
              if (data.optionValue) useAppStore.setState({ theme: data.optionValue });
            }}
          >
            {['light', 'dark', 'system'].map((value) => (
              <Option key={value} value={value}>
                {t(`settings.theme${value[0].toUpperCase()}${value.slice(1)}`)}
              </Option>
            ))}
          </Dropdown>
        </Field>
        <Switch
          label={t('fluent.samples.compact')}
          checked={density === 'compact'}
          onChange={(_, data) => setDensity(data.checked ? 'compact' : 'standard')}
        />
        <Switch
          label={t('fluent.samples.wallpaper')}
          checked={wallpaper}
          onChange={(_, data) => setWallpaper(data.checked)}
        />
        <TabList
          aria-label={t('fluent.samples.view')}
          selectedValue={view}
          onTabSelect={(_, data) => setView(data.value === 'design' ? 'design' : 'fluent')}
        >
          <Tab value="fluent">{t('fluent.samples.viewFluent')}</Tab>
          <Tab value="design">{t('fluent.samples.viewDesign')}</Tab>
        </TabList>
      </header>

      {view === 'design' ? (
        <DesignSystemSamples />
      ) : (
        <div className={styles.grid}>
          <section className={styles.section} aria-labelledby="sample-settings-heading">
            <Text as="h2" id="sample-settings-heading" size={500} weight="semibold">
              {t('fluent.samples.settings')}
            </Text>
            <SettingsSample size={size} />
          </section>

          <section className={styles.section} aria-labelledby="sample-materials-heading">
            <div className={styles.controls}>
              <Text as="h2" id="sample-materials-heading" size={500} weight="semibold">
                {t('fluent.samples.materials')}
              </Text>
              <Badge appearance="tint">{t('fluent.samples.fixture')}</Badge>
            </div>
            <Field label={t('fluent.samples.search')}>
              <Input
                value={query}
                size={size}
                contentBefore={<FluentIcon name="search" />}
                onChange={(_, data) => setQuery(data.value)}
              />
            </Field>
            <ul className={styles.list}>
              {items.map((item) => (
                <li key={item.id} className={styles.row}>
                  <FluentIcon name="document" />
                  <div className={styles.rowText}>
                    <Button
                      appearance="transparent"
                      size={size}
                      onClick={() => setSelected(item.id)}
                    >
                      {item.title}
                    </Button>
                    <Text as="p" size={200}>
                      {item.source}
                    </Text>
                  </div>
                  <Menu>
                    <MenuTrigger disableButtonEnhancement>
                      <Button
                        appearance="subtle"
                        size={size}
                        aria-label={t('fluent.samples.moreFor', { name: item.title })}
                        icon={<FluentIcon name="more" />}
                      />
                    </MenuTrigger>
                    <MenuPopover>
                      <MenuList>
                        <MenuItem onClick={() => setSelected(item.id)}>
                          {t('fluent.samples.details')}
                        </MenuItem>
                      </MenuList>
                    </MenuPopover>
                  </Menu>
                </li>
              ))}
            </ul>
            {items.length === 0 && <Text>{t('fluent.samples.noResults')}</Text>}
            {selected && (
              <div className={styles.detail}>
                <Text as="h3" weight="semibold">
                  {fixtures.find((item) => item.id === selected)?.title}
                </Text>
                <Text as="p">{t('fluent.samples.materialDetail')}</Text>
                <Button
                  size={size}
                  onClick={() => setSelected(null)}
                  icon={<FluentIcon name="back" />}
                >
                  {t('fluent.close')}
                </Button>
              </div>
            )}
          </section>

          <section
            className={`${styles.section} ${styles.narrow}`}
            aria-labelledby="sample-composer-heading"
          >
            <Text as="h2" id="sample-composer-heading" size={500} weight="semibold">
              {t('fluent.samples.composer')}
            </Text>
            <Text>{t('fluent.samples.composerHelp')}</Text>
            <Composer
              value={draft}
              onChange={setDraft}
              label={t('fluent.samples.draft')}
              modeLabel={t('fluent.samples.mode')}
              mode={mode}
              onModeChange={setMode}
              modes={['discuss', 'plan', 'execute'].map((value) => ({
                value,
                label: t(`fluent.samples.${value}`),
              }))}
              submitLabel={t('fluent.samples.submit')}
              onSubmit={(value) => {
                setSubmitted(value);
                setDraft('');
              }}
            />
            {submitted && (
              <InlineNotice intent="neutral" compact animated={false} role="status">
                <Text weight="semibold">{t('fluent.samples.submitted')}</Text>
                <p className={styles.message}>{submitted}</p>
              </InlineNotice>
            )}
          </section>
        </div>
      )}
      {pointerMenu && (
        <ContextMenu
          x={pointerMenu.x}
          y={pointerMenu.y}
          onClose={() => setPointerMenu(null)}
          items={[
            {
              type: 'item',
              label: t('fluent.samples.details'),
              icon: 'info',
              onClick: () => setSelected('one'),
            },
            {
              type: 'item',
              label: t('fluent.close'),
              icon: 'close',
              onClick: () => setPointerMenu(null),
            },
          ]}
        />
      )}
      <ConfirmDialog />
      <Toast />
    </main>
  );
}

function SettingsSample({ size }: { size: 'small' | 'medium' }) {
  const styles = useStyles();
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [choice, setChoice] = useState('standard');
  const [error, setError] = useState(false);
  const fieldSize = choice === 'compact' ? 'small' : 'medium';
  const confirmationReturnTarget = useRestoreFocusTarget();
  return (
    <Dialog open={open} onOpenChange={(_, data) => setOpen(data.open)}>
      <DialogTrigger disableButtonEnhancement>
        <Button
          className={styles.settingsTrigger}
          size={size}
          icon={<FluentIcon name="settings" />}
        >
          {t('fluent.samples.openSettings')}
        </Button>
      </DialogTrigger>
      <DialogSurface className={styles.dialog}>
        <DialogBody>
          <DialogTitle>{t('fluent.samples.settings')}</DialogTitle>
          <DialogContent className={styles.fields}>
            <Field
              label={t('fluent.samples.profileName')}
              validationState={error ? 'error' : 'none'}
              validationMessage={error ? t('fluent.samples.required') : undefined}
            >
              <Input
                size={fieldSize}
                value={name}
                onChange={(_, data) => {
                  setName(data.value);
                  setError(false);
                }}
              />
            </Field>
            <Field label={t('fluent.samples.readingSurface')}>
              <Dropdown
                size={fieldSize}
                value={t(`fluent.samples.${choice}`)}
                selectedOptions={[choice]}
                onOptionSelect={(_, data) => {
                  if (data.optionValue) setChoice(data.optionValue);
                }}
              >
                <Option value="standard">{t('fluent.samples.standard')}</Option>
                <Option value="compact">{t('fluent.samples.compact')}</Option>
              </Dropdown>
            </Field>
            <Menu>
              <MenuTrigger disableButtonEnhancement>
                <Button {...confirmationReturnTarget} icon={<FluentIcon name="more" />}>
                  {t('fluent.samples.more')}
                </Button>
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  <MenuItem
                    onClick={() =>
                      useToastStore
                        .getState()
                        .showToast(t('fluent.samples.feedback'), 'info', 60000)
                    }
                  >
                    {t('fluent.samples.showFeedback')}
                  </MenuItem>
                  <MenuItem
                    onClick={async () => {
                      const confirmed = await useConfirmStore.getState().requestConfirm({
                        title: t('fluent.samples.resetTitle'),
                        message: t('fluent.samples.resetMessage'),
                      });
                      if (confirmed) {
                        setName('');
                        setChoice('standard');
                      }
                    }}
                  >
                    {t('fluent.samples.reset')}
                  </MenuItem>
                </MenuList>
              </MenuPopover>
            </Menu>
          </DialogContent>
          <DialogActions>
            <DialogTrigger disableButtonEnhancement>
              <Button>{t('fluent.close')}</Button>
            </DialogTrigger>
            <Button
              appearance="primary"
              onClick={() => {
                if (!name.trim()) {
                  setError(true);
                  useToastStore.getState().showToast(t('fluent.samples.required'), 'error', 60000);
                } else {
                  useToastStore
                    .getState()
                    .showToast(t('fluent.samples.validated'), 'success', 60000);
                }
              }}
            >
              {t('fluent.samples.validate')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
