/**
 * Wave 9B Batch 9B.3 · Visual Studio Dictionary, Dual-Rail Isolation, Personal Prompt Codex
 * Importer, On-Demand Community Dictionary Downloader, 6 Optional Heavy Local Tools (SHA-256),
 * and Full 20-Item Official Open-Source & Community Credits UI.
 *
 * Replaces all 4 legacy localStorage placeholders with real Wave 9B SQLite/IPC persistence
 * via `visualStudioApi`, strictly using native Fluent v9 primitives and semantic CSS tokens
 * (zero inline `style={{}}`, zero raw colors, zero raw `<select>`).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG,
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS,
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
  PERSONAL_CODEX_SUPPORTED_EXTENSIONS,
  VISUAL_TAG_CATEGORIES,
  type CommunityDictionaryInstallProgress,
  type CommunityDictionaryPackDescriptor,
  type CommunityDictionaryPackFormat,
  type CommunityDictionaryPackId,
  type OptionalLocalVisualToolId,
  type PersonalCodexSourceSummary,
  type VisualContentRail,
  type VisualCreditAttribution,
  type VisualCreditIntegrationMode,
  type VisualDictionaryScopePreferences,
  type VisualTagCategory,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  ProgressBar,
  Select,
  Spinner,
  Switch,
  Tab,
  TabList,
  Textarea,
} from '../fluent';
import { OptionalVisualToolsSection } from './OptionalVisualToolsSection';
import { ContentTransition } from '../motion';
import { SettingsCard, SettingsExpander, SettingsGroup, SettingsPageHeader } from './SettingsCard';
import { useSettingsScrollReset } from './settingsScroll';
import {
  visualStudioApi,
  type AutoMosaicsExternalHookConfig,
  type OptionalLocalToolDownloadProgressEvent,
  type OptionalLocalVisualToolStatusWithMeta,
  type VisualCreditRow,
  type VisualDictionarySearchResult,
  type VisualDictionaryStats,
} from '../../api/visualStudioApi';
import { openExternalLink } from '../../api/usagePanel';
import { useAppStore } from '../../store/appStore';
import { useVisualStudioStore } from '../../store/visualStudioStore';
import { sameProjectPath } from '../../store/projectRunBusy';
import './studioDictionarySettings.css';

// ── Backward-compatible public exports preserved for external callers/tests ──

export type TagSemanticCategory =
  | 'artist'
  | 'character'
  | 'appearance'
  | 'body'
  | 'clothing'
  | 'pose'
  | 'environment'
  | 'composition'
  | 'style'
  | 'other';

export type CustomTagEntry = {
  tag: string;
  zh: string;
  category: TagSemanticCategory;
};

export const TAG_CATEGORIES: Array<{
  id: TagSemanticCategory;
  labelKey: string;
  badgeColor: 'brand' | 'informative' | 'success' | 'warning' | 'danger' | 'important' | 'subtle';
}> = [
  { id: 'artist', labelKey: 'settings.studioTagCatArtist', badgeColor: 'important' },
  { id: 'character', labelKey: 'settings.studioTagCatCharacter', badgeColor: 'brand' },
  { id: 'appearance', labelKey: 'settings.studioTagCatAppearance', badgeColor: 'informative' },
  { id: 'body', labelKey: 'settings.studioTagCatBody', badgeColor: 'warning' },
  { id: 'clothing', labelKey: 'settings.studioTagCatClothing', badgeColor: 'success' },
  { id: 'pose', labelKey: 'settings.studioTagCatPose', badgeColor: 'brand' },
  { id: 'environment', labelKey: 'settings.studioTagCatEnvironment', badgeColor: 'informative' },
  { id: 'composition', labelKey: 'settings.studioTagCatComposition', badgeColor: 'subtle' },
  { id: 'style', labelKey: 'settings.studioTagCatStyle', badgeColor: 'important' },
  { id: 'other', labelKey: 'settings.studioTagCatOther', badgeColor: 'subtle' },
];

type SettingsSubTab =
  'builtin-kb' | 'codex-importer' | 'community-packs' | 'local-tools' | 'credits';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const DEFAULT_SCOPE_PREFS: VisualDictionaryScopePreferences = {
  includeLocalAdultRail: false,
  linkSafeVisualBlurShield: false,
  enabledCommunityPackIds: [],
  enabledCodexSourceIds: [],
};

const DEFAULT_FALLBACK_STATS: VisualDictionaryStats = {
  builtinDbPath: null,
  builtinConnected: false,
  tagsGeneral: 52701,
  recipesGeneral: 3960,
  guidesGeneral: 12,
  creditsTotal: BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.length,
  localProfileConnected: false,
  includeLocalAdultRail: false,
  personalCodexGeneral: 0,
  personalCodexAdultOnly: 0,
  communityDictGeneral: 0,
  communityDictAdultOnly: 0,
};

const DEFAULT_AUTO_MOSAICS_HOOK: AutoMosaicsExternalHookConfig = {
  bundled: false,
  enabled: false,
  executablePath: null,
  extraArgs: [],
};

const FALLBACK_CREDITS: VisualCreditRow[] = BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => ({
  id: c.order,
  packId: c.creditId,
  name: c.name,
  authors: c.authors.join(' / '),
  sourceUrl: c.sourceUrl,
  licenseSpdx: c.license,
  licenseNotice: c.integrationMode,
  scopeSummary: c.distilledContentSummary,
  rail: 'general',
  sortOrder: c.order,
}));

const FALLBACK_TOOLS: OptionalLocalVisualToolStatusWithMeta[] =
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.map((meta) => ({
    toolId: meta.toolId,
    installed: false,
    verifiedSha256: null,
    installedVersion: null,
    installDir: null,
    state: 'not_installed',
    downloadAvailable: false,
    calibrationStatus: 'pending_sha256_calibration',
    executableReady: false,
    errorMessage: null,
    meta,
  }));

const VALID_CREDIT_INTEGRATION_MODES: ReadonlySet<VisualCreditIntegrationMode> = new Set([
  'native_merged',
  'ts_ported',
  'indexed_data',
  'protocol_reused',
  'ui_library',
  'distilled_knowledge',
  'optional_download',
  'methodology_inspiration',
]);

function normalizeCreditLookupKey(raw: string | undefined | null): string {
  return (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^credit-\d+-/, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

const CREDIT_ATTR_BY_ID = new Map<string, VisualCreditAttribution>(
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => [c.creditId.toLowerCase(), c]),
);

const CREDIT_ATTR_BY_SLUG = new Map<string, VisualCreditAttribution>(
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => [normalizeCreditLookupKey(c.creditId), c]),
);

const CREDIT_ATTR_BY_NAME = new Map<string, VisualCreditAttribution>(
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => [normalizeCreditLookupKey(c.name), c]),
);

const CREDIT_ATTR_BY_ORDER = new Map<number, VisualCreditAttribution>(
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => [c.order, c]),
);

function isValidCreditIntegrationMode(
  value: string | undefined | null,
): value is VisualCreditIntegrationMode {
  return Boolean(value && VALID_CREDIT_INTEGRATION_MODES.has(value as VisualCreditIntegrationMode));
}

/**
 * Resolves a SQLite credit row to a strictly allowlisted `VisualCreditIntegrationMode`
 * and bundled flag without ever concatenating arbitrary `licenseNotice` prose into i18n keys.
 */
export function resolveCreditDisplayMeta(credit: VisualCreditRow): {
  readonly mode: VisualCreditIntegrationMode;
  readonly bundled: boolean;
} {
  const packIdLower = (credit.packId ?? '').trim().toLowerCase();
  const packSlug = normalizeCreditLookupKey(credit.packId);
  const nameKey = normalizeCreditLookupKey(credit.name);

  const matched =
    CREDIT_ATTR_BY_ID.get(packIdLower) ??
    CREDIT_ATTR_BY_SLUG.get(packSlug) ??
    CREDIT_ATTR_BY_NAME.get(nameKey) ??
    BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.find((item) => {
      const itemName = normalizeCreditLookupKey(item.name);
      return Boolean(
        nameKey && itemName && (itemName.includes(nameKey) || nameKey.includes(itemName)),
      );
    }) ??
    CREDIT_ATTR_BY_ORDER.get(credit.sortOrder);

  if (matched) {
    return {
      mode: VALID_CREDIT_INTEGRATION_MODES.has(matched.integrationMode)
        ? matched.integrationMode
        : 'indexed_data',
      bundled: matched.bundledInInstaller,
    };
  }

  if (isValidCreditIntegrationMode(credit.licenseNotice)) {
    return {
      mode: credit.licenseNotice,
      bundled: credit.licenseNotice !== 'optional_download',
    };
  }

  return {
    mode: 'indexed_data',
    bundled: true,
  };
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

function getFileLocalPath(file: File): string {
  try {
    const fn = (
      window as unknown as { closureDesktop?: { fs?: { pathForFile?: (f: File) => string } } }
    ).closureDesktop?.fs?.pathForFile;
    if (typeof fn === 'function') {
      const resolved = fn(file);
      if (resolved) return resolved;
    }
  } catch {
    // Fall back to file.name when preload helper is unavailable in browser/jsdom preview
  }
  return (file as File & { path?: string }).path || file.name;
}

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
};

export function StudioDictionarySettingsPage({ t }: Props) {
  const resetSettingsScroll = useSettingsScrollReset();
  const [activeTab, setActiveTab] = useState<SettingsSubTab>('builtin-kb');
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{
    intent: 'success' | 'warning' | 'error' | 'info';
    text: string;
  } | null>(null);

  // ── Tab 1: Built-in FTS5 KB & Dual-Rail Switch ──
  const [stats, setStats] = useState<VisualDictionaryStats>(DEFAULT_FALLBACK_STATS);
  const [scopePrefs, setScopePrefs] =
    useState<VisualDictionaryScopePreferences>(DEFAULT_SCOPE_PREFS);
  const [savingScope, setSavingScope] = useState(false);
  const [ftsQuery, setFtsQuery] = useState('');
  const [ftsCategory, setFtsCategory] = useState<'all' | VisualTagCategory>('all');
  const [ftsSearching, setFtsSearching] = useState(false);
  const [ftsResult, setFtsResult] = useState<VisualDictionarySearchResult | null>(null);

  // ── Tab 2: Personal Prompt Codex Importer ──
  const [codexMode, setCodexMode] = useState<'directory' | 'files'>('directory');
  const [codexPathsText, setCodexPathsText] = useState('');
  const [codexRecursive, setCodexRecursive] = useState(true);
  const [codexSourceLabel, setCodexSourceLabel] = useState('');
  const [codexDefaultRail, setCodexDefaultRail] = useState<VisualContentRail>('general');
  const [codexAutoDetectRail, setCodexAutoDetectRail] = useState(true);
  const [codexImporting, setCodexImporting] = useState(false);
  const [codexSources, setCodexSources] = useState<PersonalCodexSourceSummary[]>([]);
  const codexFileInputRef = useRef<HTMLInputElement>(null);

  // ── Tab 3: Community Open-Source Dictionary Pack Downloader ──
  const [communityPacks, setCommunityPacks] = useState<CommunityDictionaryPackDescriptor[]>(() =>
    BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.map((p) => ({ ...p })),
  );
  const [communityProgress, setCommunityProgress] = useState<
    Partial<Record<CommunityDictionaryPackId, CommunityDictionaryInstallProgress>>
  >({});
  const [installingPackIds, setInstallingPackIds] = useState<Set<CommunityDictionaryPackId>>(
    () => new Set(),
  );
  const [customPackUrl, setCustomPackUrl] = useState('');
  const [customPackLocalPath, setCustomPackLocalPath] = useState('');
  const [customPackFormat, setCustomPackFormat] = useState<CommunityDictionaryPackFormat>('zip');
  const [customPackSha, setCustomPackSha] = useState('');
  const customPackFileRef = useRef<HTMLInputElement>(null);

  // ── Tab 4: 6 Heavy Local Optional Tools (SHA-256) + auto_mosaics Hook ──
  const [optionalTools, setOptionalTools] =
    useState<OptionalLocalVisualToolStatusWithMeta[]>(FALLBACK_TOOLS);
  const [autoMosaicsHook, setAutoMosaicsHook] =
    useState<AutoMosaicsExternalHookConfig>(DEFAULT_AUTO_MOSAICS_HOOK);
  const [toolProgress, setToolProgress] = useState<
    Partial<Record<OptionalLocalVisualToolId, OptionalLocalToolDownloadProgressEvent>>
  >({});

  // ── Tab 5: Full 20 Official Credits ──
  const [credits, setCredits] = useState<VisualCreditRow[]>(FALLBACK_CREDITS);
  const [creditsSearch, setCreditsSearch] = useState('');

  const adultRailSwitchId = useId();
  const blurShieldSwitchId = useId();
  const ftsSearchInputId = useId();
  const ftsCategoryId = useId();
  const codexModeId = useId();
  const codexPathsId = useId();
  const codexLabelId = useId();
  const codexRailId = useId();
  const codexRecursiveId = useId();
  const codexAutoDetectId = useId();
  const creditsSearchId = useId();

  const currentProjectId = useAppStore((s) => s.currentProject?.projectId ?? null);
  const currentProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const projectOpenEpoch = useAppStore((s) => s.projectOpenEpoch);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const prevProjectScopeKeyRef = useRef<string | null>(null);
  const projectScopeKey = `${currentProjectId ?? ''}|${currentProjectPath ?? ''}|${projectOpenEpoch}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const loadAll = useCallback(
    async (opts?: { resetScopedBeforeLoad?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const capturedOpenEpoch = useAppStore.getState().projectOpenEpoch;
      const capturedProjectPath = currentProjectPath;
      if (opts?.resetScopedBeforeLoad) {
        setStats(DEFAULT_FALLBACK_STATS);
        setCodexSources([]);
        setCommunityPacks(BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.map((p) => ({ ...p })));
        setFtsResult(null);
      }
      setLoading(true);
      try {
        const statsInput = capturedProjectPath ? { projectPath: capturedProjectPath } : undefined;
        const [statsRes, prefsRes, packsRes, sourcesRes, toolsRes, creditsRes] = await Promise.all([
          visualStudioApi.dictionaryStats(statsInput),
          visualStudioApi.getScopePrefs(),
          visualStudioApi.listCommunityPacks(),
          visualStudioApi.codexListSources(),
          visualStudioApi.publishToolsStatus(),
          visualStudioApi.creditsList(),
        ]);
        if (
          !mountedRef.current ||
          seq !== loadSeqRef.current ||
          useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch ||
          !sameProjectPath(useAppStore.getState().currentProject?.path ?? null, capturedProjectPath)
        ) {
          return;
        }
        if (statsRes.ok) setStats(statsRes.data);
        if (prefsRes.ok) {
          setScopePrefs(prefsRes.data);
          useVisualStudioStore.setState({
            visualDictionaryScopePrefs: prefsRes.data,
            visualSafeBlurShieldEnabled: prefsRes.data.linkSafeVisualBlurShield,
          });
        }
        if (packsRes.ok)
          setCommunityPacks(
            packsRes.data.length > 0
              ? packsRes.data
              : BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.map((p) => ({ ...p })),
          );
        if (sourcesRes.ok) setCodexSources(sourcesRes.data);
        if (toolsRes.ok) {
          const nextAutoMosaics = toolsRes.data.autoMosaicsHook ?? DEFAULT_AUTO_MOSAICS_HOOK;
          setOptionalTools(toolsRes.data.tools.length > 0 ? toolsRes.data.tools : FALLBACK_TOOLS);
          setAutoMosaicsHook(nextAutoMosaics);
          useVisualStudioStore.setState({
            visualOptionalTools: toolsRes.data.tools,
            visualAutoMosaicsHook: nextAutoMosaics,
          });
        } else {
          setOptionalTools(FALLBACK_TOOLS);
        }
        setCredits(
          creditsRes.ok && creditsRes.data.length > 0 ? creditsRes.data : FALLBACK_CREDITS,
        );
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [currentProjectPath],
  );

  useEffect(() => {
    const isProjectSwitch =
      prevProjectScopeKeyRef.current !== null && prevProjectScopeKeyRef.current !== projectScopeKey;
    prevProjectScopeKeyRef.current = projectScopeKey;
    void loadAll({ resetScopedBeforeLoad: isProjectSwitch });
  }, [loadAll, projectScopeKey]);

  // Subscribe to real-time community dictionary & local tool progress pushes
  useEffect(() => {
    const unsubCommunity = visualStudioApi.onCommunityDictInstallProgress((evt) => {
      setCommunityProgress((prev) => ({ ...prev, [evt.packId]: evt }));
    });
    const unsubTools = visualStudioApi.onToolDownloadProgress((evt) => {
      setToolProgress((prev) => ({ ...prev, [evt.toolId]: evt }));
      setOptionalTools((prev) =>
        prev.map((item) =>
          item.toolId === evt.toolId
            ? {
                ...item,
                state: evt.state,
                progressRatio: evt.progressRatio,
                errorMessage: evt.errorMessage ?? item.errorMessage,
              }
            : item,
        ),
      );
    });
    return () => {
      unsubCommunity();
      unsubTools();
    };
  }, []);

  // ── Tab 1 Handlers ──

  const handleToggleAdultRail = async (checked: boolean) => {
    setSavingScope(true);
    setNotice(null);
    const patch: Partial<VisualDictionaryScopePreferences> = {
      includeLocalAdultRail: checked,
    };
    const res = await visualStudioApi.setScopePrefs(patch);
    setSavingScope(false);
    if (res.ok) {
      setScopePrefs(res.data);
      useVisualStudioStore.setState({
        visualDictionaryScopePrefs: res.data,
        visualSafeBlurShieldEnabled: res.data.linkSafeVisualBlurShield,
      });
      setNotice({ intent: 'success', text: t('visualSettings.scopePrefsSavedNotice') });
    } else if (res.unavailable) {
      const nextPrefs: VisualDictionaryScopePreferences = { ...scopePrefs, ...patch };
      setScopePrefs(nextPrefs);
      useVisualStudioStore.setState({
        visualDictionaryScopePrefs: nextPrefs,
        visualSafeBlurShieldEnabled: nextPrefs.linkSafeVisualBlurShield,
      });
      setNotice({ intent: 'success', text: t('visualSettings.scopePrefsSavedNotice') });
    } else {
      setNotice({
        intent: 'error',
        text: t('visualSettings.scopePrefsFailedNotice', { reason: res.error }),
      });
    }
  };

  const handleToggleBlurShield = async (checked: boolean) => {
    setSavingScope(true);
    setNotice(null);
    const res = await visualStudioApi.setScopePrefs({ linkSafeVisualBlurShield: checked });
    setSavingScope(false);
    if (res.ok) {
      setScopePrefs(res.data);
      useVisualStudioStore.setState({
        visualDictionaryScopePrefs: res.data,
        visualSafeBlurShieldEnabled: res.data.linkSafeVisualBlurShield,
      });
      setNotice({ intent: 'success', text: t('visualSettings.scopePrefsSavedNotice') });
    } else if (res.unavailable) {
      const nextPrefs: VisualDictionaryScopePreferences = {
        ...scopePrefs,
        linkSafeVisualBlurShield: checked,
      };
      setScopePrefs(nextPrefs);
      useVisualStudioStore.setState({
        visualDictionaryScopePrefs: nextPrefs,
        visualSafeBlurShieldEnabled: checked,
      });
      setNotice({ intent: 'success', text: t('visualSettings.scopePrefsSavedNotice') });
    } else {
      setNotice({
        intent: 'error',
        text: t('visualSettings.scopePrefsFailedNotice', { reason: res.error }),
      });
    }
  };

  const handleRunFtsSearch = useCallback(async () => {
    const trimmed = ftsQuery.trim();
    if (!trimmed) {
      setFtsResult(null);
      return;
    }
    const capturedLoadSeq = loadSeqRef.current;
    const capturedOpenEpoch = useAppStore.getState().projectOpenEpoch;
    setFtsSearching(true);
    try {
      const res = await visualStudioApi.dictionarySearch({
        query: trimmed,
        category: ftsCategory === 'all' ? undefined : ftsCategory,
        limit: 20,
        includeCommunityPacks: true,
        includeRecipes: true,
        recipeLimit: 8,
        includeGuides: true,
        guideLimit: 4,
        scope: {
          requestedRail: scopePrefs.includeLocalAdultRail ? 'adult_only' : 'general',
          projectAdultRailEnabled: scopePrefs.includeLocalAdultRail,
        },
      });
      if (
        !mountedRef.current ||
        loadSeqRef.current !== capturedLoadSeq ||
        useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch
      )
        return;
      setFtsResult(res.ok ? res.data : { tags: [], recipes: [], guides: [] });
    } finally {
      if (mountedRef.current) setFtsSearching(false);
    }
  }, [ftsQuery, ftsCategory, scopePrefs.includeLocalAdultRail]);

  // ── Tab 2 Handlers (Personal Prompt Codex Importer) ──

  const handlePickCodexDirectory = async () => {
    const pickedRes = await visualStudioApi.codexPickLocalFiles({ mode: 'directory' });
    if (pickedRes.ok) {
      const first = pickedRes.data[0];
      const picked = first?.filePath;
      if (!picked) return;
      setCodexMode('directory');
      setCodexPathsText(picked);
      if (!codexSourceLabel.trim()) {
        const seg =
          first.name ||
          picked
            .replace(/[\\/]+$/, '')
            .split(/[\\/]/)
            .pop();
        if (seg) setCodexSourceLabel(seg);
      }
      return;
    }
    if (!pickedRes.unavailable) {
      setNotice({
        intent: 'error',
        text: t('visualSettings.codexImportFailed', { reason: pickedRes.error }),
      });
    }
  };

  const handlePickCodexFilesNative = async () => {
    const pickedRes = await visualStudioApi.codexPickLocalFiles();
    if (pickedRes.ok) {
      if (pickedRes.data.length === 0) return;
      const paths = pickedRes.data.map((f) => f.filePath).filter(Boolean);
      if (paths.length === 0) return;
      setCodexMode('files');
      setCodexPathsText(paths.join('\n'));
      if (!codexSourceLabel.trim()) {
        setCodexSourceLabel(pickedRes.data[0]?.name.replace(/\.[^.]+$/, '') ?? '');
      }
      return;
    }
    if (pickedRes.unavailable) {
      codexFileInputRef.current?.click();
      return;
    }
    setNotice({
      intent: 'error',
      text: t('visualSettings.codexImportFailed', { reason: pickedRes.error }),
    });
  };

  const handlePickCodexFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const paths = Array.from(fileList)
      .map((f) => getFileLocalPath(f))
      .filter(Boolean);
    if (paths.length === 0) return;
    setCodexMode('files');
    setCodexPathsText(paths.join('\n'));
    if (!codexSourceLabel.trim()) {
      setCodexSourceLabel(fileList[0]?.name.replace(/\.[^.]+$/, '') ?? '');
    }
    if (codexFileInputRef.current) codexFileInputRef.current.value = '';
  };

  const handleImportPersonalCodex = async () => {
    const paths = codexPathsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (paths.length === 0) {
      setNotice({ intent: 'warning', text: t('visualSettings.codexImportNeedPath') });
      return;
    }
    setCodexImporting(true);
    setNotice(null);
    try {
      const res = await visualStudioApi.codexImportLocal({
        mode: codexMode,
        recursive: codexMode === 'directory' ? codexRecursive : false,
        paths,
        defaultRatingScope: codexDefaultRail,
        autoDetectRatingScope: codexAutoDetectRail,
        sourceLabel: codexSourceLabel.trim() || undefined,
      });
      if (res.ok) {
        setNotice({
          intent: 'success',
          text: t('visualSettings.codexImportSuccess', {
            label: res.data.source.label,
            files: res.data.importedFiles.length,
            total: res.data.totalEntries,
            general: res.data.generalEntryCount,
            adult: res.data.adultOnlyEntryCount,
          }),
        });
        setCodexPathsText('');
        setCodexSourceLabel('');
        await loadAll();
      } else {
        setNotice({
          intent: 'error',
          text: t('visualSettings.codexImportFailed', { reason: res.error }),
        });
      }
    } finally {
      setCodexImporting(false);
    }
  };

  const handleToggleCodexSource = async (source: PersonalCodexSourceSummary, enabled: boolean) => {
    const res = await visualStudioApi.codexToggleSource({
      sourceId: source.sourceId,
      enabled,
    });
    if (res.ok && res.data !== null) {
      setCodexSources((prev) =>
        prev.map((item) =>
          item.sourceId === source.sourceId ? { ...item, enabled: res.data!.enabled } : item,
        ),
      );
      setNotice({
        intent: 'success',
        text: t('visualSettings.codexSourceToggledNotice', { label: source.label }),
      });
    } else {
      setNotice({
        intent: 'error',
        text: t('visualSettings.codexImportFailed', {
          reason: res.ok ? 'source-not-found' : res.error,
        }),
      });
    }
  };

  const handleRemoveCodexSource = async (sourceId: string) => {
    const res = await visualStudioApi.codexRemoveSource(sourceId);
    if (res.ok && res.data?.removed === true) {
      setCodexSources((prev) => prev.filter((item) => item.sourceId !== sourceId));
      setNotice({
        intent: 'success',
        text: t('visualSettings.codexSourceRemovedNotice', {
          count: res.data.removedEntries,
        }),
      });
      void loadAll();
    } else {
      setNotice({
        intent: 'error',
        text: t('visualSettings.codexImportFailed', {
          reason: res.ok ? 'source-not-removed' : res.error,
        }),
      });
    }
  };

  // ── Tab 3 Handlers (Community Dictionary Pack Downloader) ──

  const handlePickCustomLocalPackNative = async () => {
    const pickedRes = await visualStudioApi.pickCommunityPackArchive();
    if (pickedRes.ok) {
      if (!pickedRes.data) return;
      setCustomPackLocalPath(pickedRes.data.filePath);
      const ext = pickedRes.data.name.split('.').pop()?.toLowerCase();
      if (ext === 'csv' || ext === 'json' || ext === 'zip' || ext === 'txt') {
        setCustomPackFormat(ext);
      }
      return;
    }
    if (pickedRes.unavailable) {
      customPackFileRef.current?.click();
      return;
    }
    setNotice({
      intent: 'error',
      text: t('visualSettings.communityInstallFailed', { reason: pickedRes.error }),
    });
  };

  const handlePickCustomLocalPack = (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file) return;
    setCustomPackLocalPath(getFileLocalPath(file));
    const ext = file.name.split('.').pop()?.toLowerCase();
    if (ext === 'csv' || ext === 'json' || ext === 'zip' || ext === 'txt') {
      setCustomPackFormat(ext);
    }
    if (customPackFileRef.current) customPackFileRef.current.value = '';
  };

  const handleInstallCommunityPack = async (pack: CommunityDictionaryPackDescriptor) => {
    if (pack.id === 'custom-url' && !customPackUrl.trim() && !customPackLocalPath.trim()) {
      setNotice({ intent: 'warning', text: t('visualSettings.communityInstallNeedSource') });
      return;
    }
    const shaTrimmed = customPackSha.trim().toLowerCase();
    if (pack.id === 'custom-url' && shaTrimmed && !SHA256_HEX_RE.test(shaTrimmed)) {
      setNotice({ intent: 'warning', text: t('visualSettings.toolsShaInvalidNotice') });
      return;
    }

    setInstallingPackIds((prev) => new Set(prev).add(pack.id));
    setNotice(null);
    try {
      const res = await visualStudioApi.installCommunityPack({
        packId: pack.id,
        ...(pack.id === 'custom-url'
          ? {
              customUrl: customPackUrl.trim() || undefined,
              localArchivePath: customPackLocalPath.trim() || undefined,
              format: customPackFormat,
              expectedSha256: shaTrimmed || undefined,
            }
          : {
              format: pack.format,
              expectedSha256: pack.expectedSha256,
            }),
        explicitUserConfirmed: true,
      });

      if (res.ok) {
        setNotice({
          intent: 'success',
          text: t('visualSettings.communityInstallSuccess', {
            name: pack.name,
            total: res.data.indexedEntries,
            general: res.data.generalCount,
            adult: res.data.adultOnlyCount,
          }),
        });
        await loadAll();
      } else {
        setNotice({
          intent: 'error',
          text: t('visualSettings.communityInstallFailed', { reason: res.error }),
        });
      }
    } finally {
      setInstallingPackIds((prev) => {
        const next = new Set(prev);
        next.delete(pack.id);
        return next;
      });
    }
  };

  const handleToggleCommunityPack = async (packId: CommunityDictionaryPackId, enabled: boolean) => {
    const nextIds = enabled
      ? Array.from(new Set([...scopePrefs.enabledCommunityPackIds, packId]))
      : scopePrefs.enabledCommunityPackIds.filter((id) => id !== packId);
    const res = await visualStudioApi.setScopePrefs({ enabledCommunityPackIds: nextIds });
    if (res.ok) {
      setScopePrefs(res.data);
      setCommunityPacks((prev) => prev.map((p) => (p.id === packId ? { ...p, enabled } : p)));
    }
  };

  const handleRemoveCommunityPack = async (packId: CommunityDictionaryPackId) => {
    const res = await visualStudioApi.removeCommunityPack(packId);
    if (res.ok && res.data?.removed === true) {
      setNotice({
        intent: 'success',
        text: t('visualSettings.communityRemoveSuccess', { count: res.data.removedEntries }),
      });
      await loadAll();
    } else {
      setNotice({
        intent: 'error',
        text: t('visualSettings.communityInstallFailed', {
          reason: res.ok ? 'pack-not-removed' : res.error,
        }),
      });
    }
  };

  // ── Tab 5: Filtered 20 Official Credits ──

  const filteredCredits = useMemo(() => {
    const q = creditsSearch.trim().toLowerCase();
    const sorted = [...credits].sort((a, b) => a.sortOrder - b.sortOrder);
    if (!q) return sorted;
    return sorted.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.authors.toLowerCase().includes(q) ||
        c.licenseSpdx.toLowerCase().includes(q) ||
        c.scopeSummary.toLowerCase().includes(q) ||
        c.sourceUrl.toLowerCase().includes(q),
    );
  }, [credits, creditsSearch]);

  const localCodexTotal = stats.personalCodexGeneral + stats.personalCodexAdultOnly;
  const localCommunityTotal = stats.communityDictGeneral + stats.communityDictAdultOnly;

  return (
    <div className="visual-dict-settings" data-testid="visual-dictionary-settings-page">
      <SettingsPageHeader
        title={t('visualSettings.pageTitle')}
        description={t('visualSettings.pageSubtitle')}
        actions={
          <Button
            type="button"
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="refresh" />}
            disabled={loading}
            data-testid="visual-settings-refresh-btn"
            onClick={() => void loadAll()}
          >
            {t('visualSettings.refreshBtn')}
          </Button>
        }
      />

      {notice && (
        <MessageBar intent={notice.intent} data-testid="visual-settings-notice">
          <MessageBarBody>{notice.text}</MessageBarBody>
        </MessageBar>
      )}

      <TabList
        className="visual-dict-tablist"
        selectedValue={activeTab}
        onTabSelect={(_, data) => {
          setActiveTab(data.value as SettingsSubTab);
          resetSettingsScroll();
        }}
        aria-label={t('visualSettings.pageTitle')}
      >
        <Tab value="builtin-kb" data-testid="visual-settings-tab-builtin-kb">
          {t('visualSettings.tabBuiltinKb')}
        </Tab>
        <Tab value="codex-importer" data-testid="visual-settings-tab-codex-importer">
          {t('visualSettings.tabCodexImporter')}
        </Tab>
        <Tab value="community-packs" data-testid="visual-settings-tab-community-packs">
          {t('visualSettings.tabCommunityPacks')}
        </Tab>
        <Tab value="local-tools" data-testid="visual-settings-tab-local-tools">
          {t('visualSettings.tabLocalTools')}
        </Tab>
        <Tab value="credits" data-testid="visual-settings-tab-credits">
          {t('visualSettings.tabCredits')}
        </Tab>
      </TabList>

      {/* ═══════════════════════════════════════════════════════════════════════════
          TAB 1 · Built-in General KB (SQLite FTS5) & Dual-Rail Isolation Switch
         ═══════════════════════════════════════════════════════════════════════════ */}
      <ContentTransition transitionKey={activeTab}>
        {activeTab === 'builtin-kb' && (
          <>
            <SettingsGroup
              title={t('settings.studioDictGroup')}
              description={t('visualSettings.kbStatsGroupDesc')}
            >
              <SettingsExpander
                icon={<FluentIcon name="library" />}
                header={t('visualSettings.kbStatsGroupTitle')}
                defaultExpanded={false}
                data-testid="visual-settings-kb-stats-expander"
              >
                <div className="visual-dict-stats-grid" data-testid="visual-settings-kb-stats">
                  <div className="visual-dict-stat-tile">
                    <span className="visual-dict-stat-tile__value" data-testid="stat-tags-general">
                      {formatNumber(stats.tagsGeneral)}
                    </span>
                    <span className="visual-dict-stat-tile__label">
                      {t('visualSettings.kbStatTagsLabel')}
                    </span>
                  </div>
                  <div className="visual-dict-stat-tile">
                    <span
                      className="visual-dict-stat-tile__value"
                      data-testid="stat-recipes-general"
                    >
                      {formatNumber(stats.recipesGeneral)}
                    </span>
                    <span className="visual-dict-stat-tile__label">
                      {t('visualSettings.kbStatRecipesLabel')}
                    </span>
                  </div>
                  <div className="visual-dict-stat-tile">
                    <span
                      className="visual-dict-stat-tile__value"
                      data-testid="stat-guides-general"
                    >
                      {formatNumber(stats.guidesGeneral)}
                    </span>
                    <span className="visual-dict-stat-tile__label">
                      {t('visualSettings.kbStatGuidesLabel')}
                    </span>
                  </div>
                  <div className="visual-dict-stat-tile">
                    <span className="visual-dict-stat-tile__value" data-testid="stat-credits-total">
                      {formatNumber(stats.creditsTotal)}
                    </span>
                    <span className="visual-dict-stat-tile__label">
                      {t('visualSettings.kbStatCreditsLabel')}
                    </span>
                  </div>
                  <div className="visual-dict-stat-tile">
                    <span className="visual-dict-stat-tile__value">
                      {formatNumber(localCodexTotal)}
                    </span>
                    <span className="visual-dict-stat-tile__label">
                      {t('visualSettings.kbStatLocalCodexLabel')}
                    </span>
                  </div>
                  <div className="visual-dict-stat-tile">
                    <span className="visual-dict-stat-tile__value">
                      {formatNumber(localCommunityTotal)}
                    </span>
                    <span className="visual-dict-stat-tile__label">
                      {t('visualSettings.kbStatLocalPacksLabel')}
                    </span>
                  </div>
                </div>
              </SettingsExpander>
            </SettingsGroup>

            <SettingsGroup
              title={t('visualSettings.dualRailGroupTitle')}
              description={t('visualSettings.dualRailGroupDesc')}
            >
              <SettingsCard
                icon={<FluentIcon name="shield" />}
                header={t('visualSettings.includeAdultRailLabel')}
                description={t('visualSettings.includeAdultRailDesc')}
                labelFor={adultRailSwitchId}
                action={
                  <Switch
                    id={adultRailSwitchId}
                    checked={scopePrefs.includeLocalAdultRail}
                    disabled={savingScope}
                    data-testid="visual-settings-adult-rail-switch"
                    onChange={(_, data) => void handleToggleAdultRail(data.checked)}
                  />
                }
              />
              <SettingsCard
                icon={<FluentIcon name="eye" />}
                header={t('visualSettings.blurShieldLinkLabel')}
                description={t('visualSettings.blurShieldLinkDesc')}
                labelFor={blurShieldSwitchId}
                action={
                  <Switch
                    id={blurShieldSwitchId}
                    checked={scopePrefs.linkSafeVisualBlurShield}
                    disabled={savingScope}
                    data-testid="visual-settings-blur-shield-switch"
                    onChange={(_, data) => void handleToggleBlurShield(data.checked)}
                  />
                }
              />
            </SettingsGroup>

            <SettingsGroup
              title={t('visualSettings.ftsSearchGroupTitle')}
              description={t('visualSettings.ftsSearchGroupDesc')}
            >
              <SettingsCard layout="stacked">
                <div className="visual-dict-search-row">
                  <Input
                    id={ftsSearchInputId}
                    className="visual-dict-search-input"
                    type="search"
                    contentBefore={<FluentIcon name="search" />}
                    placeholder={t('visualSettings.ftsSearchPlaceholder')}
                    aria-label={t('visualSettings.ftsSearchPlaceholder')}
                    data-testid="visual-settings-fts-search-input"
                    value={ftsQuery}
                    onChange={(_, data) => setFtsQuery(data.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleRunFtsSearch();
                    }}
                  />
                  <Select
                    id={ftsCategoryId}
                    aria-label={t('visualSettings.ftsCategoryLabel')}
                    value={ftsCategory}
                    onChange={(e) => setFtsCategory(e.target.value as 'all' | VisualTagCategory)}
                  >
                    <option value="all">{t('visualSettings.ftsCatAll')}</option>
                    {VISUAL_TAG_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {t(`visualSettings.ftsCat_${cat}`)}
                      </option>
                    ))}
                  </Select>
                  <Button
                    type="button"
                    appearance="primary"
                    icon={<FluentIcon name="search" />}
                    disabled={ftsSearching || !ftsQuery.trim()}
                    data-testid="visual-settings-fts-search-btn"
                    onClick={() => void handleRunFtsSearch()}
                  >
                    {t('visualSettings.ftsSearchBtn')}
                  </Button>
                </div>

                <div className="visual-dict-results" data-testid="visual-settings-fts-results">
                  {ftsSearching ? (
                    <div className="visual-dict-loading-row">
                      <Spinner size="tiny" />
                      <span>{t('visualSettings.ftsSearching')}</span>
                    </div>
                  ) : ftsResult === null ? (
                    <p className="visual-dict-empty-note">{t('visualSettings.ftsEmptyPrompt')}</p>
                  ) : ftsResult.tags.length === 0 &&
                    (ftsResult.recipes?.length ?? 0) === 0 &&
                    (ftsResult.guides?.length ?? 0) === 0 ? (
                    <p className="visual-dict-empty-note">{t('visualSettings.ftsNoResults')}</p>
                  ) : (
                    <>
                      {ftsResult.tags.length > 0 && (
                        <div className="visual-dict-result-section">
                          <span className="visual-dict-result-heading">
                            {t('visualSettings.ftsTagsResultTitle', {
                              count: ftsResult.tags.length,
                            })}
                          </span>
                          <div className="visual-dict-tag-list">
                            {ftsResult.tags.map((item) => (
                              <div
                                key={`${item.source}:${item.tag}`}
                                className="visual-dict-tag-row"
                                data-testid={`fts-tag-item-${item.tag}`}
                              >
                                <div className="visual-dict-tag-row__main">
                                  <span className="visual-dict-tag-code">{item.tag}</span>
                                  <span className="visual-dict-tag-zh">{item.zhPrimary}</span>
                                  {item.zhAliases.length > 0 && (
                                    <span className="visual-dict-tag-aliases">
                                      {item.zhAliases.slice(0, 4).join(' / ')}
                                    </span>
                                  )}
                                </div>
                                <div className="visual-dict-badge-row">
                                  <Badge appearance="outline" size="small">
                                    {t(`visualSettings.ftsCat_${item.category}`)}
                                  </Badge>
                                  <Badge
                                    appearance="tint"
                                    color={item.rail === 'adult_only' ? 'warning' : 'success'}
                                    size="small"
                                  >
                                    {t(
                                      item.rail === 'adult_only'
                                        ? 'visualSettings.ftsRailAdult'
                                        : 'visualSettings.ftsRailGeneral',
                                    )}
                                  </Badge>
                                  <Badge appearance="tint" color="subtle" size="small">
                                    {t(
                                      item.source === 'community_pack'
                                        ? 'visualSettings.ftsSourceCommunity'
                                        : 'visualSettings.ftsSourceBuiltin',
                                    )}
                                  </Badge>
                                  {item.postCount > 0 && (
                                    <Badge appearance="ghost" size="small">
                                      {t('visualSettings.ftsPopularityLabel', {
                                        count: formatNumber(item.postCount),
                                      })}
                                    </Badge>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {(ftsResult.recipes?.length ?? 0) > 0 && (
                        <div className="visual-dict-result-section">
                          <span className="visual-dict-result-heading">
                            {t('visualSettings.ftsRecipesResultTitle', {
                              count: ftsResult.recipes?.length ?? 0,
                            })}
                          </span>
                          {ftsResult.recipes!.map((recipe) => (
                            <div key={recipe.recipeKey} className="visual-dict-recipe-card">
                              <div className="visual-dict-badge-row">
                                <span className="visual-dict-recipe-title">{recipe.title}</span>
                                <Badge appearance="outline" size="small">
                                  {recipe.naVersion}
                                </Badge>
                                <Badge appearance="tint" color="informative" size="small">
                                  {recipe.domain}
                                </Badge>
                              </div>
                              <p className="visual-dict-recipe-prompt">{recipe.promptPositive}</p>
                            </div>
                          ))}
                        </div>
                      )}

                      {(ftsResult.guides?.length ?? 0) > 0 && (
                        <div className="visual-dict-result-section">
                          <span className="visual-dict-result-heading">
                            {t('visualSettings.ftsGuidesResultTitle', {
                              count: ftsResult.guides?.length ?? 0,
                            })}
                          </span>
                          {ftsResult.guides!.map((guide) => (
                            <div key={guide.guideKey} className="visual-dict-recipe-card">
                              <span className="visual-dict-recipe-title">{guide.title}</span>
                              <p className="visual-dict-empty-note">{guide.summary}</p>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </SettingsCard>
            </SettingsGroup>
          </>
        )}

        {/* ═══════════════════════════════════════════════════════════════════════════
          TAB 2 · One-Click Folder / Batch Personal Prompt Codex Importer
         ═══════════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'codex-importer' && (
          <>
            <SettingsGroup
              title={t('visualSettings.codexGroupTitle')}
              description={t('visualSettings.codexGroupDesc')}
            >
              <SettingsCard layout="stacked">
                <div className="visual-dict-form-stack">
                  <div className="visual-dict-badge-row">
                    <span className="visual-dict-empty-note">
                      {t('visualSettings.codexSupportedFormatsLabel')}
                    </span>
                    {PERSONAL_CODEX_SUPPORTED_EXTENSIONS.map((ext) => (
                      <Badge key={ext} appearance="outline" size="small">
                        {ext}
                      </Badge>
                    ))}
                  </div>

                  <div className="visual-dict-action-row">
                    <Button
                      type="button"
                      appearance="secondary"
                      icon={<FluentIcon name="folder" />}
                      data-testid="codex-pick-dir-btn"
                      onClick={() => void handlePickCodexDirectory()}
                    >
                      {t('visualSettings.codexPickDirBtn')}
                    </Button>
                    <input
                      ref={codexFileInputRef}
                      type="file"
                      multiple
                      accept={PERSONAL_CODEX_SUPPORTED_EXTENSIONS.join(',')}
                      className="visual-dict-hidden-input"
                      aria-label={t('visualSettings.codexPickFilesBtn')}
                      data-testid="codex-file-input"
                      onChange={(e) => handlePickCodexFiles(e.target.files)}
                    />
                    <Button
                      type="button"
                      appearance="secondary"
                      icon={<FluentIcon name="document" />}
                      data-testid="codex-pick-files-btn"
                      onClick={() => void handlePickCodexFilesNative()}
                    >
                      {t('visualSettings.codexPickFilesBtn')}
                    </Button>
                  </div>

                  <Field label={t('visualSettings.codexPathsLabel')}>
                    <Textarea
                      id={codexPathsId}
                      className="visual-dict-textarea"
                      rows={3}
                      placeholder={t('visualSettings.codexPathsPlaceholder')}
                      data-testid="codex-paths-textarea"
                      value={codexPathsText}
                      onChange={(_, data) => setCodexPathsText(data.value)}
                    />
                  </Field>

                  <div className="visual-dict-three-col">
                    <Field label={t('visualSettings.codexModeLabel')}>
                      <Select
                        id={codexModeId}
                        value={codexMode}
                        data-testid="codex-mode-select"
                        onChange={(e) => setCodexMode(e.target.value as 'directory' | 'files')}
                      >
                        <option value="directory">{t('visualSettings.codexModeDirectory')}</option>
                        <option value="files">{t('visualSettings.codexModeFiles')}</option>
                      </Select>
                    </Field>

                    <Field label={t('visualSettings.codexSourceLabelTitle')}>
                      <Input
                        id={codexLabelId}
                        placeholder={t('visualSettings.codexSourceLabelPlaceholder')}
                        data-testid="codex-source-label-input"
                        value={codexSourceLabel}
                        onChange={(_, data) => setCodexSourceLabel(data.value)}
                      />
                    </Field>

                    <Field label={t('visualSettings.codexDefaultRailLabel')}>
                      <Select
                        id={codexRailId}
                        value={codexDefaultRail}
                        data-testid="codex-default-rail-select"
                        onChange={(e) => setCodexDefaultRail(e.target.value as VisualContentRail)}
                      >
                        <option value="general">
                          {t('visualSettings.codexDefaultRailGeneral')}
                        </option>
                        <option value="adult_only">
                          {t('visualSettings.codexDefaultRailAdult')}
                        </option>
                      </Select>
                    </Field>
                  </div>
                </div>
              </SettingsCard>

              {codexMode === 'directory' && (
                <SettingsCard
                  icon={<FluentIcon name="folder" />}
                  header={t('visualSettings.codexRecursiveLabel')}
                  description={t('visualSettings.codexRecursiveDesc')}
                  labelFor={codexRecursiveId}
                  action={
                    <Switch
                      id={codexRecursiveId}
                      checked={codexRecursive}
                      data-testid="codex-recursive-switch"
                      onChange={(_, data) => setCodexRecursive(data.checked)}
                    />
                  }
                />
              )}

              <SettingsCard
                icon={<FluentIcon name="shield" />}
                header={t('visualSettings.codexAutoDetectRailLabel')}
                description={t('visualSettings.codexAutoDetectRailDesc')}
                labelFor={codexAutoDetectId}
                action={
                  <Switch
                    id={codexAutoDetectId}
                    checked={codexAutoDetectRail}
                    data-testid="codex-auto-detect-switch"
                    onChange={(_, data) => setCodexAutoDetectRail(data.checked)}
                  />
                }
              />

              <SettingsCard>
                <div className="visual-dict-action-row">
                  <Button
                    type="button"
                    appearance="primary"
                    icon={<FluentIcon name="upload" />}
                    disabled={codexImporting}
                    data-testid="codex-import-submit-btn"
                    onClick={() => void handleImportPersonalCodex()}
                  >
                    {codexImporting
                      ? t('visualSettings.codexImportingBtn')
                      : t('visualSettings.codexImportSubmitBtn')}
                  </Button>
                </div>
              </SettingsCard>
            </SettingsGroup>

            <SettingsGroup
              title={t('visualSettings.codexSourcesGroupTitle')}
              description={t('visualSettings.codexSourcesGroupDesc')}
            >
              {codexSources.length === 0 ? (
                <SettingsCard>
                  <p className="visual-dict-empty-note" data-testid="codex-sources-empty">
                    {t('visualSettings.codexSourcesEmpty')}
                  </p>
                </SettingsCard>
              ) : (
                <div data-testid="codex-sources-list">
                  {codexSources.map((src) => (
                    <SettingsCard
                      key={src.sourceId}
                      icon={<FluentIcon name={src.mode === 'directory' ? 'folder' : 'document'} />}
                      header={src.label}
                      description={`${src.rootPaths.join(' · ')} — ${t(
                        'visualSettings.codexSourceCounts',
                        {
                          general: src.generalEntryCount,
                          adult: src.adultOnlyEntryCount,
                        },
                      )}`}
                      data-testid={`codex-source-row-${src.sourceId}`}
                      action={
                        <div className="visual-dict-action-row">
                          <Badge appearance="outline" size="small">
                            {t(
                              src.mode === 'directory'
                                ? 'visualSettings.codexSourceModeDir'
                                : 'visualSettings.codexSourceModeFiles',
                            )}
                          </Badge>
                          <Switch
                            checked={src.enabled}
                            aria-label={t('visualSettings.codexSourceToggleLabel', {
                              label: src.label,
                            })}
                            data-testid={`codex-source-toggle-${src.sourceId}`}
                            onChange={(_, data) => void handleToggleCodexSource(src, data.checked)}
                          />
                          <Button
                            type="button"
                            size="small"
                            appearance="subtle"
                            icon={<FluentIcon name="delete" />}
                            data-testid={`codex-source-remove-${src.sourceId}`}
                            onClick={() => void handleRemoveCodexSource(src.sourceId)}
                          >
                            {t('visualSettings.codexSourceRemoveBtn')}
                          </Button>
                        </div>
                      }
                    />
                  ))}
                </div>
              )}
            </SettingsGroup>
          </>
        )}

        {/* ═══════════════════════════════════════════════════════════════════════════
          TAB 3 · On-Demand Community Open-Source Dictionary Pack Downloader (4 Packs)
         ═══════════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'community-packs' && (
          <SettingsGroup
            title={t('visualSettings.communityGroupTitle')}
            description={
              <span data-testid="community-packs-not-bundled-banner">
                {t('visualSettings.communityNotBundledBanner')}
              </span>
            }
          >
            {communityPacks.map((pack) => {
              const isInstalling = installingPackIds.has(pack.id);
              const prog = communityProgress[pack.id];
              const isInstalled = Boolean(pack.installed);
              const isEnabled =
                pack.enabled ?? scopePrefs.enabledCommunityPackIds.includes(pack.id);
              const progressRatio =
                prog && prog.totalBytes && prog.totalBytes > 0
                  ? Math.min(1, prog.bytesDownloaded / prog.totalBytes)
                  : prog?.stage === 'completed'
                    ? 1
                    : undefined;

              return (
                <SettingsCard
                  key={pack.id}
                  icon={<FluentIcon name="cloud" />}
                  header={pack.name}
                  description={pack.description}
                  data-testid={`community-pack-card-${pack.id}`}
                  action={
                    <div className="visual-dict-action-row">
                      {isInstalled && (
                        <Switch
                          checked={isEnabled}
                          aria-label={t('visualSettings.communityEnableLabel', { name: pack.name })}
                          data-testid={`community-pack-toggle-${pack.id}`}
                          onChange={(_, data) =>
                            void handleToggleCommunityPack(pack.id, data.checked)
                          }
                        />
                      )}
                      <Button
                        type="button"
                        size="small"
                        appearance={isInstalled ? 'secondary' : 'primary'}
                        icon={<FluentIcon name="download" />}
                        disabled={isInstalling}
                        data-testid={`community-pack-install-${pack.id}`}
                        onClick={() => void handleInstallCommunityPack(pack)}
                      >
                        {isInstalling
                          ? t('visualSettings.communityInstallingBtn')
                          : isInstalled
                            ? t('visualSettings.communityReinstallBtn')
                            : t('visualSettings.communityInstallBtn')}
                      </Button>
                      {isInstalled && (
                        <Button
                          type="button"
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="delete" />}
                          disabled={isInstalling}
                          data-testid={`community-pack-remove-${pack.id}`}
                          onClick={() => void handleRemoveCommunityPack(pack.id)}
                        >
                          {t('visualSettings.communityUninstallBtn')}
                        </Button>
                      )}
                    </div>
                  }
                >
                  <div className="visual-dict-badge-row">
                    <Badge appearance="tint" color="informative" size="small">
                      {t('visualSettings.communityNotBundledBadge')}
                    </Badge>
                    <Badge
                      appearance="tint"
                      color={isInstalled ? 'success' : 'subtle'}
                      size="small"
                      data-testid={`community-pack-status-${pack.id}`}
                    >
                      {isInstalled
                        ? t('visualSettings.communityInstalledBadge', {
                            count: formatNumber(pack.entryCount ?? 0),
                          })
                        : t('visualSettings.communityNotInstalledBadge')}
                    </Badge>
                    <span className="visual-dict-empty-note">
                      {t('visualSettings.communityAuthorLicense', {
                        author: pack.author,
                        license: pack.license,
                      })}
                    </span>
                  </div>

                  {prog && prog.stage !== 'completed' && (
                    <div
                      className="visual-dict-progress-box"
                      data-testid={`community-pack-progress-${pack.id}`}
                    >
                      <ProgressBar value={progressRatio} />
                      <span className="visual-dict-progress-label">
                        {t(`visualSettings.communityStage_${prog.stage}`)}
                        {prog.indexedEntries > 0 ? ` (${formatNumber(prog.indexedEntries)})` : ''}
                      </span>
                    </div>
                  )}

                  {pack.id === 'custom-url' && (
                    <div
                      className="visual-dict-custom-pack-fields"
                      data-testid="community-custom-pack-form"
                    >
                      <div className="visual-dict-two-col">
                        <Field label={t('visualSettings.communityCustomUrlLabel')}>
                          <Input
                            placeholder={t('visualSettings.communityCustomUrlPlaceholder')}
                            data-testid="community-custom-url-input"
                            value={customPackUrl}
                            onChange={(_, data) => setCustomPackUrl(data.value)}
                          />
                        </Field>
                        <Field label={t('visualSettings.communityCustomFormatLabel')}>
                          <Select
                            value={customPackFormat}
                            data-testid="community-custom-format-select"
                            onChange={(e) =>
                              setCustomPackFormat(e.target.value as CommunityDictionaryPackFormat)
                            }
                          >
                            <option value="zip">ZIP</option>
                            <option value="csv">CSV</option>
                            <option value="json">JSON</option>
                            <option value="txt">TXT</option>
                          </Select>
                        </Field>
                      </div>
                      <div className="visual-dict-two-col">
                        <Field label={t('visualSettings.communityCustomLocalPathLabel')}>
                          <div className="visual-dict-action-row">
                            <Input
                              className="visual-dict-search-input"
                              placeholder={t('visualSettings.communityCustomLocalPathPlaceholder')}
                              data-testid="community-custom-local-input"
                              value={customPackLocalPath}
                              onChange={(_, data) => setCustomPackLocalPath(data.value)}
                            />
                            <input
                              ref={customPackFileRef}
                              type="file"
                              accept=".csv,.json,.zip,.txt"
                              className="visual-dict-hidden-input"
                              onChange={(e) => handlePickCustomLocalPack(e.target.files)}
                            />
                            <Button
                              type="button"
                              size="small"
                              appearance="secondary"
                              icon={<FluentIcon name="openFolder" />}
                              data-testid="community-pick-local-pack-btn"
                              onClick={() => void handlePickCustomLocalPackNative()}
                            >
                              {t('visualSettings.communityPickLocalPackBtn')}
                            </Button>
                          </div>
                        </Field>
                        <Field label={t('visualSettings.communityCustomShaLabel')}>
                          <Input
                            placeholder={t('visualSettings.communityCustomShaPlaceholder')}
                            data-testid="community-custom-sha-input"
                            value={customPackSha}
                            onChange={(_, data) => setCustomPackSha(data.value)}
                          />
                        </Field>
                      </div>
                    </div>
                  )}
                </SettingsCard>
              );
            })}
          </SettingsGroup>
        )}

        {/* ═══════════════════════════════════════════════════════════════════════════
          TAB 4 · 6 Heavy Local Optional Tools (SHA-256) + auto_mosaics External Hook
         ═══════════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'local-tools' && (
          <OptionalVisualToolsSection
            optionalTools={optionalTools}
            setOptionalTools={setOptionalTools}
            autoMosaicsHook={autoMosaicsHook}
            toolProgress={toolProgress}
            onReload={() => loadAll()}
            onNotice={setNotice}
            t={t}
          />
        )}

        {/* ═══════════════════════════════════════════════════════════════════════════
          TAB 5 · Official Visual Studio Open-Source & Community Credits (All 20)
         ═══════════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'credits' && (
          <SettingsGroup
            title={t('visualSettings.creditsGroupTitle', { count: credits.length })}
            description={t('visualSettings.creditsGroupDesc')}
          >
            <SettingsCard layout="stacked">
              <div className="visual-credits-toolbar">
                <Input
                  id={creditsSearchId}
                  className="visual-dict-search-input"
                  type="search"
                  contentBefore={<FluentIcon name="search" />}
                  placeholder={t('visualSettings.creditsSearchPlaceholder')}
                  aria-label={t('visualSettings.creditsSearchPlaceholder')}
                  data-testid="visual-credits-search-input"
                  value={creditsSearch}
                  onChange={(_, data) => setCreditsSearch(data.value)}
                />
                <Badge
                  appearance="tint"
                  color="brand"
                  size="medium"
                  data-testid="visual-credits-count-badge"
                >
                  {t('visualSettings.creditsCountBadge', {
                    count: filteredCredits.length,
                    total: credits.length,
                  })}
                </Badge>
              </div>
            </SettingsCard>

            {filteredCredits.length === 0 ? (
              <SettingsCard>
                <p className="visual-dict-empty-note">{t('visualSettings.creditsEmptySearch')}</p>
              </SettingsCard>
            ) : (
              <div className="visual-credits-list" data-testid="visual-credits-list">
                {filteredCredits.map((credit) => {
                  const { mode, bundled } = resolveCreditDisplayMeta(credit);
                  const modeKey = `visualSettings.creditsMode_${mode}`;
                  const orderLabel = `#${String(credit.sortOrder).padStart(2, '0')}`;

                  return (
                    <article
                      key={credit.packId}
                      className="visual-credit-card"
                      data-testid={`visual-credit-card-${credit.packId}`}
                    >
                      <div className="visual-credit-card__head">
                        <div className="visual-credit-card__title-group">
                          <span className="visual-credit-card__index">{orderLabel}</span>
                          <span className="visual-credit-card__name">{credit.name}</span>
                        </div>
                        <div className="visual-dict-badge-row">
                          <Badge appearance="outline" size="small">
                            {t(modeKey)}
                          </Badge>
                          <Badge
                            appearance="tint"
                            color={bundled ? 'success' : 'informative'}
                            size="small"
                          >
                            {t(
                              bundled
                                ? 'visualSettings.creditsBundledBadge'
                                : 'visualSettings.creditsOptionalBadge',
                            )}
                          </Badge>
                        </div>
                      </div>

                      <div className="visual-credit-card__meta">
                        <span>
                          <strong>{t('visualSettings.creditsAuthorsLabel')}</strong>
                          {credit.authors}
                        </span>
                        <span>
                          <strong>{t('visualSettings.creditsLicenseLabel')}</strong>
                          {credit.licenseSpdx}
                        </span>
                        <span>
                          <strong>{t('visualSettings.creditsScopeLabel')}</strong>
                          {credit.scopeSummary}
                        </span>
                      </div>

                      <div className="visual-credit-card__footer">
                        <span className="visual-credit-card__url">{credit.sourceUrl}</span>
                        <Button
                          type="button"
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="openInNew" />}
                          onClick={() => void openExternalLink(credit.sourceUrl)}
                        >
                          {t('visualSettings.creditsSourceLinkBtn')}
                        </Button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </SettingsGroup>
        )}
      </ContentTransition>
    </div>
  );
}
