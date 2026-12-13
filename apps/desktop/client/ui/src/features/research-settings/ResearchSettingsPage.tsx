import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type {
  ResearchConfigSave,
  ResearchConfigView,
  WikiSiteOverride,
} from '@closure/shared-contracts';
import { DEFAULT_SEARCH_ENGINE_ORDER } from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Select,
  Switch,
  makeStyles,
} from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
  SettingsPageHeader,
} from '../../shared/components/settings/SettingsCard';
import { SecretVaultWarningBanner } from '../../shared/components/settings/SecretVaultWarningBanner';
import { ExternalMcpDiscoverySection } from '../../shared/components/settings/ExternalMcpDiscoverySection';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import {
  resolveSecretVaultErrorKey,
  resolveSecretVaultErrorMessage,
} from '../../shared/utils/secretVaultError';
import { openExternalLink } from '../../shared/api/usagePanel';
import {
  fetchResearchConfig,
  ResearchConfigNotDispatchedError,
  saveResearchConfig,
} from '../../shared/api/researchConfig';
import { useToastStore } from '../../shared/store/toastStore';
import { KeyInputRow } from './KeyInputRow';
import { ManagedToolsSection } from './ManagedToolsSection';
import { useManagedToolsController } from './managedToolsClient';
import {
  buildMineruSave,
  clearSubmittedMineruSecrets,
  MineruConfigSection,
  seedMineruDraft,
  type MineruDraft,
} from './MineruConfigSection';
import {
  buildProxyNetPayload,
  clearSubmittedProxySecrets,
  NetworkProxySection,
  seedProxyDraft,
  validateProxyDraft,
  type ProxyDraft,
} from './NetworkProxySection';
import { SearchEngineOrderSettings, type SearchSelectionMode } from './SearchEngineOrderSettings';
import {
  clearCachedResearchConfigView,
  DEFAULT_ENABLED_WIKI_PRESET_IDS,
  getCachedResearchConfigView,
  parseEngineOrder,
  serializeWikiToggleTokens,
  setCachedResearchConfigView,
  splitDisabledFreeAndWikiTokens,
  type WikiSearchKind,
  type WikiSiteDraft,
} from './researchSettingsUtils';
import './research-settings.css';

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  parserFocusRequest?: number;
};

type XAuthMode = 'anonymous' | 'xai' | 'grok';
type PaidEngineId = 'tavily' | 'bocha' | 'brave' | 'exa' | 'anysearch';

const PAID_API_ENGINES: readonly PaidEngineId[] = ['tavily', 'bocha', 'brave', 'exa', 'anysearch'];

const X_MODEL_PRESETS = ['grok-3', 'grok-3-mini'] as const;
const DEFAULT_GROK_CLIENT_VERSION = '0.1.0';

function paidEngineKeyLabel(
  engine: PaidEngineId,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (engine) {
    case 'tavily':
      return t('researchSettings.tavilyKey');
    case 'bocha':
      return t('researchSettings.bochaKey');
    case 'brave':
      return t('searchBoostSettings.braveKey');
    case 'exa':
      return t('searchBoostSettings.exaKey');
    case 'anysearch':
      return t('researchSettings.anysearchKey');
  }
}

function seedDraft(view: ResearchConfigView) {
  const { disabledFreeEngines, wikiPresetToggles } = splitDisabledFreeAndWikiTokens(
    view.search.disabledFreeEngines,
  );
  return {
    searchSelectionMode: view.search.engineOrder ? ('manual' as const) : ('automatic' as const),
    engineOrderText: (view.search.engineOrder ?? DEFAULT_SEARCH_ENGINE_ORDER).join(', '),
    disabledFreeEngines,
    wikiPresetToggles,
    jinaFallbackEnabled: view.search.jinaFallbackEnabled ?? false,
    redditArchiveEnabled: view.search.redditArchiveEnabled ?? false,
    xAuthMode: view.search.xAuthMode ?? 'anonymous',
    xModel: view.search.xModel ?? '',
    grokClientVersion: view.search.grokClientVersion ?? '',
    xKeySet: {
      xai: view.search.xaiApiKeySet ?? false,
      grok: view.search.grokSessionSet ?? false,
    },
    enabledApiEngines: [...(view.search.enabledApiEngines ?? [])],
    keySet: {
      tavily: view.search.tavilyApiKeySet,
      bocha: view.search.bochaApiKeySet,
      anysearch: view.search.anysearchApiKeySet,
      brave: view.search.braveApiKeySet,
      exa: view.search.exaApiKeySet,
    },
    wikiSites: (view.search.wikiSitesOverrides ?? []).map((s) => ({ ...s })),
    proxyDraft: seedProxyDraft(view.net),
  };
}

const useExternalMcpDedupStyles = makeStyles({
  body: {
    '& .ext-mcp-discovery__desc': {
      display: 'none',
    },
  },
});

export function ResearchSettingsPage({ t, parserFocusRequest }: Props) {
  const externalMcpDedupStyles = useExternalMcpDedupStyles();
  const externalMcpBodyT = useCallback(
    (key: string, vars?: Record<string, string | number>) =>
      key === 'agent.externalMcp.description' ? '' : t(key, vars),
    [t],
  );
  const showToast = useToastStore((s) => s.showToast);
  const jinaHintId = useId();
  const redditHintId = useId();
  const xModeHintId = useId();
  const xModelHintId = useId();
  const xSessionHintId = useId();
  const xSessionErrorId = useId();
  const xVersionHintId = useId();
  const grokSessionInput = useRef<HTMLInputElement>(null);

  const managed = useManagedToolsController();

  const initialCachedView = getCachedResearchConfigView();
  const initialSeed = initialCachedView ? seedDraft(initialCachedView) : null;

  const [loaded, setLoaded] = useState<ResearchConfigView | null>(initialCachedView);
  const parserGroup = useRef<HTMLDivElement>(null);
  const focusedParserRequest = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (
      !loaded ||
      !parserGroup.current ||
      parserFocusRequest === undefined ||
      focusedParserRequest.current === parserFocusRequest
    ) {
      return;
    }
    focusedParserRequest.current = parserFocusRequest;
    parserGroup.current.focus({ preventScroll: true });
    parserGroup.current.scrollIntoView({ block: 'start' });
  }, [loaded, parserFocusRequest]);

  const [loadFailed, setLoadFailed] = useState(false);

  // Search & Wiki draft
  const [searchSelectionMode, setSearchSelectionMode] = useState<SearchSelectionMode>(
    initialSeed?.searchSelectionMode ?? 'automatic',
  );
  const [engineOrderText, setEngineOrderText] = useState(
    initialSeed?.engineOrderText ?? DEFAULT_SEARCH_ENGINE_ORDER.join(', '),
  );
  const [disabledFreeEngines, setDisabledFreeEngines] = useState<string[]>(
    initialSeed?.disabledFreeEngines ?? [],
  );
  const [wikiPresetToggles, setWikiPresetToggles] = useState<Record<string, boolean>>(
    initialSeed?.wikiPresetToggles ?? {},
  );
  const [manualOrderInvalid, setManualOrderInvalid] = useState(false);
  const [manualValidationAttempt, setManualValidationAttempt] = useState(0);
  const [jinaFallbackEnabled, setJinaFallbackEnabled] = useState(
    initialSeed?.jinaFallbackEnabled ?? false,
  );
  const [redditArchiveEnabled, setRedditArchiveEnabled] = useState(
    initialSeed?.redditArchiveEnabled ?? false,
  );
  const [xAuthMode, setXAuthMode] = useState<XAuthMode>(initialSeed?.xAuthMode ?? 'anonymous');
  const [xModel, setXModel] = useState(initialSeed?.xModel ?? '');
  const [grokClientVersion, setGrokClientVersion] = useState(initialSeed?.grokClientVersion ?? '');
  const [xaiKey, setXaiKey] = useState('');
  const [grokSessionJson, setGrokSessionJson] = useState('');
  const [xKeySet, setXKeySet] = useState(initialSeed?.xKeySet ?? { xai: false, grok: false });
  const [clearXKeys, setClearXKeys] = useState({ xai: false, grok: false });
  const [grokJsonInvalid, setGrokJsonInvalid] = useState(false);

  const [paidKeyDrafts, setPaidKeyDrafts] = useState<Record<PaidEngineId, string>>({
    tavily: '',
    bocha: '',
    anysearch: '',
    brave: '',
    exa: '',
  });
  const [enabledApiEngines, setEnabledApiEngines] = useState<string[]>(
    initialSeed?.enabledApiEngines ?? [],
  );
  const [keySet, setKeySet] = useState<Record<PaidEngineId, boolean>>(
    initialSeed?.keySet ?? {
      tavily: false,
      bocha: false,
      anysearch: false,
      brave: false,
      exa: false,
    },
  );
  const [clearKeys, setClearKeys] = useState<Record<PaidEngineId, boolean>>({
    tavily: false,
    bocha: false,
    anysearch: false,
    brave: false,
    exa: false,
  });
  const [wikiSites, setWikiSites] = useState<WikiSiteDraft[]>(initialSeed?.wikiSites ?? []);
  const [customWikiExpanded, setCustomWikiExpanded] = useState(
    (initialSeed?.wikiSites.length ?? 0) > 0,
  );

  // Proxy draft
  const [proxyDraft, setProxyDraft] = useState<ProxyDraft>(
    () => initialSeed?.proxyDraft ?? seedProxyDraft(undefined),
  );

  // MinerU draft
  const [mineru, setMineru] = useState<MineruDraft | null>(() =>
    initialCachedView ? seedMineruDraft(initialCachedView.docParserV2) : null,
  );

  const [reading, setReading] = useState(false);
  const [needsReadback, setNeedsReadback] = useState(false);
  const [notice, setNotice] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  const mounted = useRef(true);
  const readRequest = useRef(0);
  const editEpoch = useRef(0);
  const markEdited = () => {
    editEpoch.current++;
    setDirty(true);
  };

  const hydrate = useCallback((view: ResearchConfigView) => {
    setCachedResearchConfigView(view);
    setLoaded(view);
    const draft = seedDraft(view);
    setSearchSelectionMode(draft.searchSelectionMode);
    setEngineOrderText(draft.engineOrderText);
    setDisabledFreeEngines(draft.disabledFreeEngines);
    setWikiPresetToggles(draft.wikiPresetToggles);
    setJinaFallbackEnabled(draft.jinaFallbackEnabled);
    setRedditArchiveEnabled(draft.redditArchiveEnabled);
    setXAuthMode(draft.xAuthMode);
    setXModel(draft.xModel);
    setGrokClientVersion(draft.grokClientVersion);
    setXKeySet(draft.xKeySet);
    setEnabledApiEngines(draft.enabledApiEngines);
    setKeySet(draft.keySet);
    setWikiSites(draft.wikiSites);
    setCustomWikiExpanded(draft.wikiSites.length > 0);
    setProxyDraft(draft.proxyDraft);
    setMineru(seedMineruDraft(view.docParserV2));
    setDirty(false);
  }, []);

  function clearSubmittedSecretDrafts(
    submittedPaid: Record<PaidEngineId, string>,
    submittedXai: string,
    submittedGrok: string,
  ) {
    setPaidKeyDrafts((curr) => ({
      tavily: curr.tavily === submittedPaid.tavily ? '' : curr.tavily,
      bocha: curr.bocha === submittedPaid.bocha ? '' : curr.bocha,
      anysearch: curr.anysearch === submittedPaid.anysearch ? '' : curr.anysearch,
      brave: curr.brave === submittedPaid.brave ? '' : curr.brave,
      exa: curr.exa === submittedPaid.exa ? '' : curr.exa,
    }));
    setXaiKey((curr) => (curr === submittedXai ? '' : curr));
    setGrokSessionJson((curr) => (curr === submittedGrok ? '' : curr));
    setClearXKeys({ xai: false, grok: false });
    setClearKeys({
      tavily: false,
      bocha: false,
      anysearch: false,
      brave: false,
      exa: false,
    });
    setGrokJsonInvalid(false);
  }

  function resetAllSecretDrafts() {
    setPaidKeyDrafts({ tavily: '', bocha: '', anysearch: '', brave: '', exa: '' });
    setXaiKey('');
    setGrokSessionJson('');
    setClearXKeys({ xai: false, grok: false });
    setClearKeys({
      tavily: false,
      bocha: false,
      anysearch: false,
      brave: false,
      exa: false,
    });
    setGrokJsonInvalid(false);
  }

  async function reloadSaved() {
    const ticket = ++readRequest.current;
    const epoch = editEpoch.current;
    setReading(true);
    const view = await fetchResearchConfig();
    if (!mounted.current || ticket !== readRequest.current) return;
    setReading(false);
    if (epoch !== editEpoch.current) {
      setNotice('researchSettings.reloadStale');
      return;
    }
    if (!view) {
      setNotice('researchSettings.readUnavailable');
      setLoadFailed(!loaded);
      return;
    }
    hydrate(view);
    resetAllSecretDrafts();
    setNeedsReadback(false);
    setNotice('');
    setLoadFailed(false);
  }

  useEffect(() => {
    mounted.current = true;
    const ticket = ++readRequest.current;
    const epochAtStart = editEpoch.current;
    void fetchResearchConfig().then((view) => {
      if (!mounted.current || ticket !== readRequest.current) return;
      if (!view) {
        if (!loaded) setLoadFailed(true);
        return;
      }
      if (epochAtStart !== editEpoch.current) return;
      hydrate(view);
    });
    return () => {
      mounted.current = false;
    };
  }, [hydrate]);

  // ── Free search capsules, Wiki preset capsules & paid API helpers ──

  function isWikiPresetEnabled(presetId: string): boolean {
    if (Object.prototype.hasOwnProperty.call(wikiPresetToggles, presetId)) {
      return Boolean(wikiPresetToggles[presetId]);
    }
    if (wikiSites.some((row) => row.id.trim() === presetId)) {
      return true;
    }
    return DEFAULT_ENABLED_WIKI_PRESET_IDS.has(presetId);
  }

  function toggleWikiPresetCapsule(presetId: string) {
    markEdited();
    const nextEnabled = !isWikiPresetEnabled(presetId);
    const defaultEnabled = DEFAULT_ENABLED_WIKI_PRESET_IDS.has(presetId);
    setWikiPresetToggles((curr) => {
      const next = { ...curr };
      if (nextEnabled === defaultEnabled) {
        delete next[presetId];
      } else {
        next[presetId] = nextEnabled;
      }
      return next;
    });
  }

  function toggleFreeEngineCapsule(engineId: string) {
    markEdited();
    setDisabledFreeEngines((curr) =>
      curr.includes(engineId) ? curr.filter((id) => id !== engineId) : [...curr, engineId],
    );
  }

  function restoreFreeEngineDefaults() {
    if (
      searchSelectionMode !== 'automatic' ||
      engineOrderText !== DEFAULT_SEARCH_ENGINE_ORDER.join(', ') ||
      disabledFreeEngines.length > 0 ||
      enabledApiEngines.length > 0
    ) {
      markEdited();
    }
    setSearchSelectionMode('automatic');
    setManualOrderInvalid(false);
    setEngineOrderText(DEFAULT_SEARCH_ENGINE_ORDER.join(', '));
    setDisabledFreeEngines([]);
    setEnabledApiEngines([]);
  }

  function togglePaidApiSwitch(engine: PaidEngineId, checked: boolean) {
    const alreadyEnabled = enabledApiEngines.includes(engine);
    if (checked === alreadyEnabled) return;
    markEdited();
    setEnabledApiEngines((curr) =>
      checked
        ? [...curr.filter((id) => id !== engine), engine]
        : curr.filter((id) => id !== engine),
    );
  }

  function handlePaidKeyChange(engine: PaidEngineId, value: string) {
    if (value === paidKeyDrafts[engine]) return;
    markEdited();
    setPaidKeyDrafts((curr) => ({ ...curr, [engine]: value }));
    if (value.trim()) {
      setClearKeys((curr) => ({ ...curr, [engine]: false }));
      setEnabledApiEngines((curr) => (curr.includes(engine) ? curr : [...curr, engine]));
    }
  }

  function handlePaidKeyToggleClear(engine: PaidEngineId) {
    markEdited();
    setPaidKeyDrafts((curr) => ({ ...curr, [engine]: '' }));
    setClearKeys((curr) => ({ ...curr, [engine]: !curr[engine] }));
  }

  // ── Wiki custom-site rows ──

  function updateWikiSite(index: number, patch: Partial<WikiSiteDraft>) {
    const current = wikiSites[index];
    if (
      !current ||
      Object.entries(patch).every(([key, value]) => current[key as keyof WikiSiteDraft] === value)
    ) {
      return;
    }
    markEdited();
    setWikiSites((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  function addWikiSite() {
    markEdited();
    setCustomWikiExpanded(true);
    setWikiSites((rows) => [
      ...rows,
      { id: '', name: '', apiBaseUrl: '', searchKind: 'opensearch' },
    ]);
  }

  function removeWikiSite(index: number) {
    if (!wikiSites[index]) return;
    markEdited();
    setWikiSites((rows) => rows.filter((_, i) => i !== index));
  }

  // ── Save ──

  async function onSave() {
    if (!loaded || saving || reading || needsReadback) return;
    let parserSave: ResearchConfigSave['docParserV2'];
    try {
      parserSave = mineru ? buildMineruSave(mineru) : undefined;
    } catch {
      setNotice('researchSettings.mineruInvalid');
      return;
    }

    const engineOrder =
      searchSelectionMode === 'manual' ? parseEngineOrder(engineOrderText) : undefined;
    if (searchSelectionMode === 'manual' && !engineOrder) {
      setManualOrderInvalid(true);
      setManualValidationAttempt((attempt) => attempt + 1);
      showToast(t('searchBoostSettings.manualRequired'), 'error');
      return;
    }

    const proxyValidationKey = validateProxyDraft(proxyDraft);
    if (proxyValidationKey) {
      showToast(t(proxyValidationKey), 'error');
      return;
    }

    const wikiRows = wikiSites.map((row) => ({
      id: row.id.trim(),
      name: row.name.trim(),
      apiBaseUrl: row.apiBaseUrl.trim(),
      searchKind: row.searchKind,
    }));
    const hasPartialRow = wikiRows.some(
      (row) =>
        [row.id, row.name, row.apiBaseUrl].some(Boolean) && !(row.id && row.name && row.apiBaseUrl),
    );
    if (hasPartialRow) {
      showToast(t('researchSettings.validationWikiRow'), 'error');
      return;
    }

    if (!clearXKeys.grok && grokSessionJson.trim()) {
      try {
        const session: unknown = JSON.parse(grokSessionJson);
        if (!session || typeof session !== 'object' || Array.isArray(session)) {
          throw new Error('not an object');
        }
      } catch {
        setGrokJsonInvalid(true);
        grokSessionInput.current?.focus();
        showToast(t('searchBoostXSettings.invalidSessionJson'), 'error');
        return;
      }
    }

    const wikiOverrides: WikiSiteOverride[] | undefined = wikiRows
      .filter((row) => row.id && row.name && row.apiBaseUrl)
      .map((row) => ({ ...row }));

    const submittedPaid = { ...paidKeyDrafts };
    const submittedXai = xaiKey;
    const submittedGrok = grokSessionJson;
    const submittedProxy = { ...proxyDraft };

    const combinedDisabledTokens = [
      ...disabledFreeEngines,
      ...serializeWikiToggleTokens(wikiPresetToggles),
    ];

    const payload: ResearchConfigSave = {
      net: buildProxyNetPayload(submittedProxy),
      search: {
        ...(engineOrder ? { engineOrder } : {}),
        ...(combinedDisabledTokens.length > 0
          ? { disabledFreeEngines: combinedDisabledTokens }
          : {}),
        jinaFallbackEnabled,
        redditArchiveEnabled,
        xAuthMode,
        xModel: xModel.trim(),
        grokClientVersion: grokClientVersion.trim(),
        xaiApiKey: clearXKeys.xai ? null : submittedXai.trim() || undefined,
        grokSessionJson: clearXKeys.grok ? null : submittedGrok.trim() || undefined,
        wikiSitesOverrides: wikiOverrides && wikiOverrides.length > 0 ? wikiOverrides : undefined,
        tavilyApiKey: clearKeys.tavily ? null : submittedPaid.tavily.trim() || undefined,
        bochaApiKey: clearKeys.bocha ? null : submittedPaid.bocha.trim() || undefined,
        anysearchApiKey: clearKeys.anysearch ? null : submittedPaid.anysearch.trim() || undefined,
        braveApiKey: clearKeys.brave ? null : submittedPaid.brave.trim() || undefined,
        exaApiKey: clearKeys.exa ? null : submittedPaid.exa.trim() || undefined,
        enabledApiEngines: enabledApiEngines.length > 0 ? enabledApiEngines : undefined,
      },
      docParser: loaded.docParser,
      ...(parserSave ? { docParserV2: parserSave } : {}),
    };

    const epoch = editEpoch.current;
    setSaving(true);
    setNotice('');
    try {
      await saveResearchConfig(payload);
    } catch (error) {
      if (!mounted.current) {
        if (!(error instanceof ResearchConfigNotDispatchedError)) {
          clearCachedResearchConfigView();
        }
        return;
      }
      if (error instanceof ResearchConfigNotDispatchedError) {
        setSaving(false);
        setNotice(
          error.reason === 'invalid'
            ? 'researchSettings.saveNotDispatchedInvalid'
            : 'researchSettings.saveNotDispatchedUnavailable',
        );
        return;
      }
      const vaultKey = resolveSecretVaultErrorKey(error);
      const vaultMessage = resolveSecretVaultErrorMessage(error, t);
      clearCachedResearchConfigView();
      setSaving(false);
      if (vaultKey && vaultMessage) {
        setNotice(vaultKey);
        showToast(vaultMessage, 'error');
        return;
      }
      setNeedsReadback(true);
      setNotice('researchSettings.saveUncertain');
      showToast(
        t('researchSettings.saveFailed', { reason: t('researchSettings.saveUnknownReason') }),
        'error',
      );
      return;
    }
    clearCachedResearchConfigView();
    if (!mounted.current) return;

    setXKeySet((current) => ({
      xai: clearXKeys.xai ? false : submittedXai.trim() ? true : current.xai,
      grok: clearXKeys.grok ? false : submittedGrok.trim() ? true : current.grok,
    }));
    setKeySet((current) => ({
      tavily: clearKeys.tavily ? false : submittedPaid.tavily.trim() ? true : current.tavily,
      bocha: clearKeys.bocha ? false : submittedPaid.bocha.trim() ? true : current.bocha,
      anysearch: clearKeys.anysearch
        ? false
        : submittedPaid.anysearch.trim()
          ? true
          : current.anysearch,
      brave: clearKeys.brave ? false : submittedPaid.brave.trim() ? true : current.brave,
      exa: clearKeys.exa ? false : submittedPaid.exa.trim() ? true : current.exa,
    }));
    clearSubmittedSecretDrafts(submittedPaid, submittedXai, submittedGrok);
    setMineru((current) => clearSubmittedMineruSecrets(current, mineru));
    setProxyDraft((current) => clearSubmittedProxySecrets(current, submittedProxy));

    setSaving(false);
    setNeedsReadback(true);
    setReading(true);
    const ticket = ++readRequest.current;
    const fresh = await fetchResearchConfig();
    if (ticket === readRequest.current && fresh && !(parserSave && !fresh.docParserV2)) {
      setCachedResearchConfigView(fresh);
    }
    if (!mounted.current || ticket !== readRequest.current) return;
    setReading(false);
    if (!fresh || (parserSave && !fresh.docParserV2)) {
      setNotice('researchSettings.savedReadbackUnavailable');
      return;
    }
    if (epoch !== editEpoch.current) {
      setNotice('researchSettings.savedNewerDraft');
      return;
    }
    setLoaded(fresh);
    setProxyDraft(seedProxyDraft(fresh.net));
    setMineru(seedMineruDraft(fresh.docParserV2));
    setXKeySet({
      xai: fresh.search.xaiApiKeySet ?? false,
      grok: fresh.search.grokSessionSet ?? false,
    });
    setKeySet({
      tavily: fresh.search.tavilyApiKeySet,
      bocha: fresh.search.bochaApiKeySet,
      anysearch: fresh.search.anysearchApiKeySet,
      brave: fresh.search.braveApiKeySet,
      exa: fresh.search.exaApiKeySet,
    });
    setNeedsReadback(false);
    setDirty(false);
    showToast(t('researchSettings.saved'), 'success');
  }

  if (loadFailed) {
    return (
      <div className="settings-page research-settings-page">
        <p className="research-hint" role="alert">
          {t('researchSettings.loadFailed')}
        </p>
        <Button disabled={reading} onClick={() => void reloadSaved()}>
          {t('researchSettings.reloadSaved')}
        </Button>
      </div>
    );
  }

  const browserStatus = managed.snapshot.tools.browser;
  const browserBusy =
    managed.busyKey === 'pick-path:browser' || managed.busyKey === 'clear-path:browser';

  if (!loaded) {
    return (
      <div
        className="settings-page research-settings-page"
        data-testid="research-settings-skeleton-shell"
      >
        <SettingsPageHeader
          title={t('settings.research')}
          description={t('researchSettings.pageSubtitle')}
          actions={
            <div className="research-header-actions">
              <Button type="button" appearance="primary" icon={<FluentIcon name="save" />} disabled>
                {t('researchSettings.save')}
              </Button>
            </div>
          }
        />

        <SettingsGroup
          className="research-section"
          title={t('researchSettings.searchTitle')}
          description={t('researchSettings.searchSubtitle')}
          data-testid="research-card-search-wiki-skeleton"
        >
          <SettingsCard className="research-field-card">
            <div className="research-skeleton-stack" aria-busy="true">
              <div className="research-skeleton-bar research-skeleton-bar--title" />
              <div className="research-skeleton-pills">
                <span className="research-skeleton-pill" />
                <span className="research-skeleton-pill" />
                <span className="research-skeleton-pill" />
                <span className="research-skeleton-pill" />
              </div>
            </div>
          </SettingsCard>
        </SettingsGroup>

        <SettingsGroup
          className="research-section"
          title={t('researchSettings.readingGroupTitle')}
          description={t('researchSettings.readingGroupSubtitle')}
          data-testid="research-card-reading-social-skeleton"
        >
          <SettingsCard className="research-field-card">
            <div className="research-tool-title-line">
              <span className="research-block-title">
                {t('researchSettings.builtinReaderTitle')}
              </span>
            </div>
            <p className="research-block-desc">{t('researchSettings.builtinReaderDesc')}</p>
          </SettingsCard>
        </SettingsGroup>

        <SettingsGroup
          className="research-section"
          title={t('researchSettings.docTitle')}
          description={t('researchSettings.docSubtitle')}
          data-testid="research-card-doc-parsing-skeleton"
        >
          <SettingsCard className="research-field-card">
            <div className="research-skeleton-stack" aria-busy="true">
              <div className="research-skeleton-bar research-skeleton-bar--title" />
              <div className="research-skeleton-bar" />
            </div>
          </SettingsCard>
        </SettingsGroup>

        <div data-testid="research-card-managed-tools-skeleton">
          <ManagedToolsSection
            t={t}
            snapshot={managed.snapshot}
            busyKey={managed.busyKey}
            onAction={managed.runAction}
            testId="research-managed-tools-section-skeleton"
          />
        </div>

        <SettingsGroup
          className="research-section"
          title={t('researchSettings.proxyTitle')}
          description={t('researchSettings.proxySubtitle')}
          data-testid="research-card-network-proxy-skeleton"
        >
          <SettingsCard className="research-field-card">
            <div className="research-block-head">
              <span className="research-block-title">{t('researchSettings.proxyMode')}</span>
            </div>
          </SettingsCard>
        </SettingsGroup>
      </div>
    );
  }

  return (
    <div className="settings-page research-settings-page">
      {/* ── Page Header ── */}
      <SettingsPageHeader
        title={t('settings.research')}
        description={t('researchSettings.pageSubtitle')}
        actions={
          <div className="research-header-actions">
            {dirty ? (
              <span className="research-unsaved-pill" data-testid="research-unsaved-indicator">
                {t('researchSettings.unsavedChanges')}
              </span>
            ) : null}
            <Button
              type="button"
              appearance="primary"
              icon={<FluentIcon name="save" />}
              onClick={() => void onSave()}
              disabled={saving || reading || needsReadback}
            >
              {saving ? t('researchSettings.saving') : t('researchSettings.save')}
            </Button>
          </div>
        }
      />

      <SecretVaultWarningBanner t={t} />

      {notice || !loaded.docParserV2 ? (
        <div className="research-banner-row">
          {notice ? (
            <p className="research-block-desc" role="alert">
              {t(notice)}
            </p>
          ) : (
            <span />
          )}
          <Button
            type="button"
            size="small"
            appearance="secondary"
            disabled={saving || reading}
            onClick={() => void reloadSaved()}
          >
            {t('researchSettings.reloadSaved')}
          </Button>
        </div>
      ) : null}

      {/* ── Card Group 1: Web & Wiki Search ── */}
      <SettingsGroup
        className="research-section"
        title={t('researchSettings.searchTitle')}
        description={t('researchSettings.searchSubtitle')}
        data-testid="research-card-search-wiki"
      >
        <SearchEngineOrderSettings
          mode={searchSelectionMode}
          engineOrderText={engineOrderText}
          disabledFreeEngines={disabledFreeEngines}
          onModeChange={(mode) => {
            if (mode !== searchSelectionMode) markEdited();
            setSearchSelectionMode(mode);
            setManualOrderInvalid(false);
          }}
          onEngineOrderChange={(value) => {
            if (value !== engineOrderText) markEdited();
            setEngineOrderText(value);
            setManualOrderInvalid(false);
          }}
          onToggleFreeEngine={toggleFreeEngineCapsule}
          onRestoreDefaults={restoreFreeEngineDefaults}
          validationError={manualOrderInvalid ? t('searchBoostSettings.manualRequired') : undefined}
          validationAttempt={manualValidationAttempt}
          disabled={saving}
          t={t}
        />

        <SettingsCard className="research-field-card">
          <div className="research-block-head">
            <div className="research-block-title-col">
              <span className="research-block-title">{t('researchSettings.wikiPresetsTitle')}</span>
              <p className="research-block-desc">{t('researchSettings.wikiSubtitle')}</p>
            </div>

            <Button
              type="button"
              appearance="secondary"
              size="small"
              icon={<FluentIcon name="add" />}
              disabled={saving}
              onClick={addWikiSite}
            >
              {t('researchSettings.wikiAdd')}
            </Button>
          </div>

          {loaded.wikiPresets.length > 0 ? (
            <>
              <div
                className="research-capsule-bar"
                role="group"
                aria-label={t('researchSettings.wikiPresetsTitle')}
              >
                {loaded.wikiPresets.map((preset) => {
                  const enabled = isWikiPresetEnabled(preset.id);
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={saving}
                      aria-pressed={enabled}
                      data-testid={`wiki-preset-capsule-${preset.id}`}
                      className={`research-engine-capsule${enabled ? ' research-engine-capsule--active' : ''}`}
                      onClick={() => toggleWikiPresetCapsule(preset.id)}
                    >
                      <StatusIndicator status={enabled ? 'success' : 'idle'} />
                      <span>{preset.name}</span>
                    </button>
                  );
                })}
              </div>
              <p className="form-field-hint">{t('researchFast.wikiPresetToggleHint')}</p>
            </>
          ) : (
            <p className="research-block-desc">{t('researchSettings.wikiPresetsEmpty')}</p>
          )}

          {customWikiExpanded || wikiSites.length > 0 ? (
            <div className="research-wiki-section">
              <div className="research-block-head">
                <span className="form-field-label">{t('researchSettings.wikiCustomTitle')}</span>
                {wikiSites.length === 0 ? (
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    onClick={() => setCustomWikiExpanded(false)}
                  >
                    {t('researchSettings.wikiCustomCollapse')}
                  </Button>
                ) : null}
              </div>

              {wikiSites.length === 0 ? (
                <span className="form-field-hint">{t('researchSettings.wikiEmpty')}</span>
              ) : (
                wikiSites.map((row, index) => (
                  <div className="research-wiki-row" key={index}>
                    <Input
                      className="form-field-input"
                      value={row.id}
                      disabled={saving}
                      onChange={(e) => updateWikiSite(index, { id: e.target.value })}
                      placeholder={t('researchSettings.wikiId')}
                      aria-label={t('researchSettings.wikiId')}
                    />
                    <Input
                      className="form-field-input"
                      value={row.name}
                      disabled={saving}
                      onChange={(e) => updateWikiSite(index, { name: e.target.value })}
                      placeholder={t('researchSettings.wikiName')}
                      aria-label={t('researchSettings.wikiName')}
                    />
                    <Input
                      className="form-field-input"
                      value={row.apiBaseUrl}
                      disabled={saving}
                      onChange={(e) => updateWikiSite(index, { apiBaseUrl: e.target.value })}
                      placeholder="https://prts.wiki"
                      aria-label={t('researchSettings.wikiUrl')}
                    />
                    <Select
                      className="form-field-input"
                      value={row.searchKind}
                      disabled={saving}
                      onChange={(e) =>
                        updateWikiSite(index, {
                          searchKind: e.target.value as WikiSearchKind,
                        })
                      }
                      aria-label={t('researchSettings.wikiSearchKind')}
                    >
                      <option value="opensearch">
                        {t('researchSettings.wikiKind_opensearch')}
                      </option>
                      <option value="fulltext">{t('researchSettings.wikiKind_fulltext')}</option>
                    </Select>
                    <Button
                      type="button"
                      appearance="subtle"
                      className="research-wiki-remove"
                      disabled={saving}
                      onClick={() => removeWikiSite(index)}
                      aria-label={t('researchSettings.wikiDelete')}
                    >
                      <FluentIcon name="delete" />
                    </Button>
                  </div>
                ))
              )}
              <span className="form-field-hint">{t('researchSettings.wikiHint')}</span>
            </div>
          ) : null}
        </SettingsCard>

        <SettingsExpander
          header={t('researchSettings.paidApiExpanderTitle')}
          description={t('researchSettings.paidApiExpanderDesc')}
          data-testid="expander-paid-search"
        >
          <div className="research-expander-stack">
            <div
              className="research-paid-api-list"
              role="group"
              aria-label={t('searchBoostSettings.apiEnginesTitle')}
            >
              {PAID_API_ENGINES.map((engine) => {
                const enabled = enabledApiEngines.includes(engine);
                const configured = keySet[engine];
                const clearPending = clearKeys[engine];
                const keyValue = paidKeyDrafts[engine];
                const keyLabel = paidEngineKeyLabel(engine, t);
                const placeholder = clearPending
                  ? t('researchSettings.keyClearPending')
                  : configured
                    ? t('researchSettings.keyConfigured')
                    : t('researchSettings.keyPlaceholder');

                return (
                  <div
                    key={engine}
                    className="research-paid-api-row"
                    data-testid={`paid-api-row-${engine}`}
                  >
                    <Switch
                      checked={enabled}
                      disabled={saving}
                      label={t(`researchSettings.paidEngine_${engine}`)}
                      aria-label={t('searchBoostSettings.enableApiEngine', { engine })}
                      data-testid={`paid-api-switch-${engine}`}
                      onChange={(_, data) => togglePaidApiSwitch(engine, !!data.checked)}
                    />

                    <label className="research-paid-api-key">
                      <Input
                        type="password"
                        className="form-field-input"
                        value={keyValue}
                        disabled={saving}
                        placeholder={placeholder}
                        autoComplete="off"
                        aria-label={keyLabel}
                        onChange={(e) => handlePaidKeyChange(engine, e.target.value)}
                      />
                      {configured || clearPending ? (
                        <Button
                          type="button"
                          size="small"
                          disabled={saving}
                          className={`settings-danger-button${clearPending ? ' is-active' : ''}`}
                          onClick={() => handlePaidKeyToggleClear(engine)}
                          aria-label={
                            clearPending
                              ? t('researchSettings.keyClearUndo')
                              : t('researchSettings.keyClear')
                          }
                          title={
                            clearPending
                              ? t('researchSettings.keyClearUndo')
                              : t('researchSettings.keyClearHint')
                          }
                        >
                          <FluentIcon name={clearPending ? 'undo' : 'delete'} />
                        </Button>
                      ) : null}
                    </label>
                  </div>
                );
              })}
            </div>

            <p className="form-field-hint" data-testid="research-builtin-metasearch-note">
              {t('researchSettings.builtinMetasearchNote')}
            </p>
          </div>
        </SettingsExpander>
      </SettingsGroup>

      {/* ── Card Group 2: Web Reading & Controlled Browser ── */}
      <SettingsGroup
        className="research-section"
        title={t('researchSettings.readingGroupTitle')}
        description={t('researchSettings.readingGroupSubtitle')}
        data-testid="research-card-reading-browser"
      >
        <SettingsCard className="research-field-card">
          <div className="research-tool-title-line">
            <span className="research-block-title">{t('researchSettings.builtinReaderTitle')}</span>
          </div>
          <p className="research-block-desc">{t('researchSettings.builtinReaderDesc')}</p>
        </SettingsCard>

        <SettingsCard className="research-field-card">
          <div className="research-tool-row" data-testid="controlled-browser-row">
            <div className="research-tool-top">
              <div className="research-tool-info">
                <div className="research-tool-title-line">
                  <span className="research-block-title">
                    {t('researchSettings.browserRowTitle')}
                  </span>
                  {browserStatus.state === 'ready' ? (
                    <span className="research-status-badge research-status-badge--ready">
                      {browserStatus.source === 'custom'
                        ? t('researchSettings.browserReadyCustom')
                        : t('researchSettings.browserReadyAuto')}
                    </span>
                  ) : (
                    <span className="research-status-badge research-status-badge--neutral">
                      {t('researchSettings.browserMissingBadge')}
                    </span>
                  )}
                </div>

                {browserStatus.state === 'ready' ? (
                  <>
                    <p className="research-block-desc">
                      {browserStatus.label
                        ? `${browserStatus.label} — ${t('researchSettings.browserRowDesc')}`
                        : t('researchSettings.browserRowDesc')}
                    </p>
                    {browserStatus.executablePath ? (
                      <span className="research-tool-path">{browserStatus.executablePath}</span>
                    ) : null}
                  </>
                ) : (
                  <>
                    <p className="research-block-desc">
                      {t('researchSettings.browserMissingHint')}
                    </p>
                    <p className="research-block-desc">
                      {t('researchSettings.browserInstallGuide')}
                    </p>
                  </>
                )}

                {browserStatus.errorMessage ? (
                  <span className="research-inline-warn" role="alert">
                    {browserStatus.errorMessage}
                  </span>
                ) : null}
              </div>

              <div className="research-tool-actions">
                <Button
                  type="button"
                  appearance="secondary"
                  size="small"
                  icon={<FluentIcon name="openFolder" />}
                  disabled={browserBusy}
                  data-testid="browser-pick-path"
                  onClick={() => void managed.runAction({ action: 'pick-path', toolId: 'browser' })}
                >
                  {browserStatus.state === 'ready'
                    ? t('researchSettings.browserChangePath')
                    : t('researchSettings.browserPickPath')}
                </Button>

                {browserStatus.source === 'custom' ? (
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    icon={<FluentIcon name="undo" />}
                    disabled={browserBusy}
                    data-testid="browser-reset-auto"
                    onClick={() =>
                      void managed.runAction({ action: 'clear-path', toolId: 'browser' })
                    }
                  >
                    {t('researchSettings.browserResetAuto')}
                  </Button>
                ) : null}

                {browserStatus.state !== 'ready' ? (
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    icon={<FluentIcon name="openInNew" />}
                    onClick={() =>
                      openExternalLink(
                        browserStatus.installGuideUrl || 'https://www.microsoft.com/edge',
                      )
                    }
                  >
                    {t('researchSettings.browserInstallLink')}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </SettingsCard>

        <SettingsExpander
          header={t('researchSettings.communityExpanderTitle')}
          description={t('researchSettings.communityExpanderDesc')}
          data-testid="expander-community-routes"
        >
          <div className="research-expander-stack">
            <div className="research-subblock">
              <div className="research-switch-row">
                <span className="research-block-title">
                  {t('searchBoostFetchSettings.enableJina')}
                </span>
                <Switch
                  checked={jinaFallbackEnabled}
                  aria-label={t('searchBoostFetchSettings.enableJina')}
                  aria-describedby={jinaHintId}
                  disabled={saving}
                  onChange={(_, data) => {
                    if (!!data.checked !== jinaFallbackEnabled) markEdited();
                    setJinaFallbackEnabled(!!data.checked);
                  }}
                />
              </div>
              <span id={jinaHintId} className="form-field-hint">
                {t('searchBoostFetchSettings.jinaHint')}
              </span>
            </div>

            <div className="research-subblock">
              <div className="research-switch-row">
                <span className="research-block-title">
                  {t('searchBoostRedditSettings.enableArchive')}
                </span>
                <Switch
                  checked={redditArchiveEnabled}
                  aria-label={t('searchBoostRedditSettings.enableArchive')}
                  aria-describedby={redditHintId}
                  disabled={saving}
                  onChange={(_, data) => {
                    if (!!data.checked !== redditArchiveEnabled) markEdited();
                    setRedditArchiveEnabled(!!data.checked);
                  }}
                />
              </div>
              <span id={redditHintId} className="form-field-hint">
                {t('searchBoostRedditSettings.archiveHint')}
              </span>
            </div>

            <div className="research-subblock">
              <div className="research-block-head">
                <div className="research-block-title-col">
                  <span className="research-block-title">{t('searchBoostXSettings.title')}</span>
                  <span id={xModeHintId} className="research-block-desc">
                    {t(`searchBoostXSettings.${xAuthMode}Hint`)}
                  </span>
                </div>

                <SegmentedControl<'anonymous' | 'xai' | 'grok'>
                  variant="unstyled"
                  className="research-segmented"
                  optionClassName="research-segmented-btn"
                  activeOptionClassName="research-segmented-btn--active"
                  aria-label={t('searchBoostXSettings.mode')}
                  aria-describedby={xModeHintId}
                  disabled={saving}
                  value={xAuthMode}
                  onChange={(modeVal) => {
                    if (modeVal !== xAuthMode) markEdited();
                    setXAuthMode(modeVal);
                    if (modeVal === 'grok' && !grokClientVersion.trim()) {
                      setGrokClientVersion(DEFAULT_GROK_CLIENT_VERSION);
                    }
                  }}
                  options={(['anonymous', 'xai', 'grok'] as const).map((modeVal) => ({
                    value: modeVal,
                    label: t(`searchBoostXSettings.${modeVal}`),
                  }))}
                />
              </div>

              {clearXKeys.xai || xaiKey.trim() || clearXKeys.grok || grokSessionJson.trim() ? (
                <div className="research-chip-row">
                  {clearXKeys.xai || xaiKey.trim() ? (
                    <>
                      <span role="status" className="form-field-hint">
                        {t(
                          `searchBoostXSettings.${clearXKeys.xai ? 'xaiClearPending' : 'xaiReplacePending'}`,
                        )}
                      </span>
                      <Button
                        type="button"
                        size="small"
                        appearance="subtle"
                        disabled={saving}
                        onClick={() => {
                          markEdited();
                          setXaiKey('');
                          setClearXKeys((current) => ({ ...current, xai: false }));
                        }}
                      >
                        {t('searchBoostXSettings.cancelXaiChange')}
                      </Button>
                    </>
                  ) : null}

                  {clearXKeys.grok || grokSessionJson.trim() ? (
                    <>
                      <span role="status" className="form-field-hint">
                        {t(
                          `searchBoostXSettings.${clearXKeys.grok ? 'grokClearPending' : 'grokReplacePending'}`,
                        )}
                      </span>
                      <Button
                        type="button"
                        size="small"
                        appearance="subtle"
                        disabled={saving}
                        onClick={() => {
                          markEdited();
                          setGrokSessionJson('');
                          setGrokJsonInvalid(false);
                          setClearXKeys((current) => ({ ...current, grok: false }));
                        }}
                      >
                        {t('searchBoostXSettings.cancelGrokChange')}
                      </Button>
                    </>
                  ) : null}
                </div>
              ) : null}

              {xAuthMode !== 'anonymous' ? (
                <div className="research-mineru-pane">
                  <div
                    className="research-chip-row"
                    aria-label={t('searchBoostXSettings.presetModelsLabel')}
                  >
                    <span className="form-field-hint">
                      {t('searchBoostXSettings.presetModelsLabel')}:
                    </span>
                    {X_MODEL_PRESETS.map((presetId) => {
                      const active = xModel.trim() === presetId;
                      return (
                        <button
                          key={presetId}
                          type="button"
                          disabled={saving}
                          aria-pressed={active}
                          data-testid={`x-model-preset-${presetId}`}
                          className={`research-engine-capsule${active ? ' research-engine-capsule--active' : ''}`}
                          onClick={() => {
                            if (xModel !== presetId) markEdited();
                            setXModel(presetId);
                          }}
                        >
                          {presetId}
                        </button>
                      );
                    })}
                  </div>

                  <label className="form-field-input-row">
                    <span className="form-field-input-label">
                      {t('searchBoostXSettings.model')}
                    </span>
                    <Input
                      className="form-field-input"
                      value={xModel}
                      disabled={saving}
                      onChange={(event) => {
                        if (event.target.value !== xModel) markEdited();
                        setXModel(event.target.value);
                      }}
                      aria-label={t('searchBoostXSettings.model')}
                      aria-describedby={xModelHintId}
                      placeholder={t('searchBoostXSettings.modelPlaceholder')}
                    />
                  </label>
                  <span id={xModelHintId} className="form-field-hint">
                    {t('searchBoostXSettings.modelHint')}
                  </span>

                  {xAuthMode === 'xai' ? (
                    <KeyInputRow
                      label={t('searchBoostXSettings.xaiKey')}
                      value={xaiKey}
                      configured={xKeySet.xai}
                      clearPending={clearXKeys.xai}
                      disabled={saving}
                      t={t}
                      onChange={(value) => {
                        if (value !== xaiKey) markEdited();
                        setXaiKey(value);
                        if (value.trim()) {
                          setClearXKeys((current) => ({ ...current, xai: false }));
                        }
                      }}
                      onToggleClear={() => {
                        markEdited();
                        setXaiKey('');
                        setClearXKeys((current) => ({ ...current, xai: !current.xai }));
                      }}
                    />
                  ) : (
                    <>
                      <label className="form-field-input-row">
                        <span className="form-field-input-label">
                          {t('searchBoostXSettings.clientVersion')}
                        </span>
                        <Input
                          className="form-field-input"
                          value={grokClientVersion}
                          disabled={saving}
                          onChange={(event) => {
                            if (event.target.value !== grokClientVersion) markEdited();
                            setGrokClientVersion(event.target.value);
                          }}
                          aria-label={t('searchBoostXSettings.clientVersion')}
                          aria-describedby={xVersionHintId}
                        />
                      </label>
                      <span id={xVersionHintId} className="form-field-hint">
                        {t('searchBoostXSettings.clientVersionHint')}
                      </span>

                      <KeyInputRow
                        label={t('searchBoostXSettings.sessionJson')}
                        value={grokSessionJson}
                        configured={xKeySet.grok}
                        clearPending={clearXKeys.grok}
                        disabled={saving}
                        t={t}
                        inputRef={grokSessionInput}
                        invalid={grokJsonInvalid}
                        describedBy={`${xSessionHintId}${grokJsonInvalid ? ` ${xSessionErrorId}` : ''}`}
                        onChange={(value) => {
                          if (value !== grokSessionJson) markEdited();
                          setGrokSessionJson(value);
                          setGrokJsonInvalid(false);
                          if (value.trim()) {
                            setClearXKeys((current) => ({ ...current, grok: false }));
                          }
                        }}
                        onToggleClear={() => {
                          markEdited();
                          setGrokSessionJson('');
                          setGrokJsonInvalid(false);
                          setClearXKeys((current) => ({ ...current, grok: !current.grok }));
                        }}
                      />
                      <span id={xSessionHintId} className="form-field-hint">
                        {t('searchBoostXSettings.importHint')}
                      </span>
                      {grokJsonInvalid ? (
                        <span id={xSessionErrorId} role="alert" className="research-inline-warn">
                          {t('searchBoostXSettings.invalidSessionJson')}
                        </span>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </SettingsExpander>
      </SettingsGroup>

      {/* ── Card Group 3: Document & Multi-format Parsing ── */}
      <div
        ref={parserGroup}
        tabIndex={-1}
        role="group"
        aria-label={t('researchSettings.docTitle')}
        data-testid="research-card-doc-parsing"
      >
        <MineruConfigSection
          draft={mineru}
          onChange={(next) => {
            markEdited();
            setMineru(next);
          }}
          disabled={saving}
          t={t}
        />
      </div>

      {/* ── Card Group 4: Local Media & Extensions Hub ── */}
      <ManagedToolsSection
        t={t}
        snapshot={managed.snapshot}
        busyKey={managed.busyKey}
        onAction={managed.runAction}
      />

      {/* ── Card Group 5: Network Proxy ── */}
      <NetworkProxySection
        draft={proxyDraft}
        onChange={(next) => {
          markEdited();
          setProxyDraft(next);
        }}
        disabled={saving}
        t={t}
      />

      {/* ── Card Group 6: External MCP Discovery ── */}
      <SettingsGroup data-testid="research-card-external-mcp">
        <SettingsExpander
          icon={<FluentIcon name="code" />}
          header={t('agent.mcp')}
          description={t('agent.externalMcp.description')}
          defaultExpanded={false}
          data-testid="expander-external-mcp"
        >
          <div className={externalMcpDedupStyles.body}>
            <ExternalMcpDiscoverySection t={externalMcpBodyT} />
          </div>
        </SettingsExpander>
      </SettingsGroup>
    </div>
  );
}
