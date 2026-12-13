import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApiKeyEntry,
  CliDiscoveryResult,
  ModelConfig,
  ModelProtocol,
  RemoteModel,
} from '@closure/shared-contracts';
import { isCliProtocol, isGoogleProtocol, resolveModelInfo } from '@closure/shared-contracts';
import { loadRemoteModels } from '../../shared/api/generation';
import { chatGPTApi } from '../../shared/api/chatgpt';
import { discoverCliProvider } from '../../shared/api/cliBridge';
import { invalidateCliDiscoverySnapshotCache } from './useCliModelDiscovery';
import { discoverCodexImageModels } from '../../shared/api/codexLogin';
import { managedCodexErrorMessage } from '../../shared/model/managedCodexError';
import { resolveSecretVaultErrorMessage } from '../../shared/utils/secretVaultError';
import { antigravityAcpDiagnosticMessage } from './antigravityAcpError';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  cliModelOutputLimitSupported,
  draftCustomHeadersRecord,
  draftToKey,
  emptyKeyDraft,
  emptyModelDefaults,
  emptyModelPricing,
  findKeyDraftIssue,
  isKeyDirty,
  isLocalLoopbackBaseUrl,
  keyToDraft,
  nextKeyId,
  updateDecisionDraft,
  type KeyDraft,
  type KeyDraftModel,
} from './utils';
import { localizeIssueVars, PROTOCOL_LABEL_KEYS } from './providerLabels';
import { shouldAutoEnableAntigravityModel } from './antigravityModelFilter';
import {
  clearAntigravityAutoProvisionDismissed,
  clearAntigravityKeyAutoProvisioned,
  isAntigravityAutoProvisionDismissed,
  markAntigravityAutoProvisionDismissed,
  useAntigravityAutoProvision,
} from './useAntigravityAutoProvision';
import {
  autoFillBlankPrimaryTaskSlots,
  formatEnhancedGenerationRejection,
  validateDecisionRoutingDraft,
  validateEnhancedGenerationDraft,
} from './rolesModel';

export type ModelLibraryState = {
  draft: KeyDraft;
  selectedKey: ApiKeyEntry | null;
  editorMode: 'idle' | 'creating' | 'editing';
  dirty: boolean;
  remoteModels: RemoteModel[];
  refreshing: boolean;
  refreshError: string | null;
  notice: string | null;
  saveError: string | null;
  justSaved: boolean;
  pendingDeleteId: string | null;
  pendingDeleteKey: ApiKeyEntry | null;
  cliLoginHint: boolean;
  cliDiscovery: CliDiscoveryResult | null;
};

export type ModelLibraryActions = {
  updateDraft: (values: Partial<KeyDraft>) => void;
  updateModelEntry: (index: number, values: Partial<KeyDraftModel>) => void;
  removeModelEntry: (index: number) => void;
  startNewKey: (
    initialProtocol?: ModelProtocol,
    options?: { initialName?: string; startClean?: boolean },
  ) => void;
  selectKey: (key: ApiKeyEntry) => void;
  backToList: () => void;
  discardDraft: () => void;
  applyDraft: () => Promise<boolean>;
  requestDelete: (id: string) => void;
  cancelDelete: () => void;
  confirmDelete: () => Promise<void>;
  refreshModels: () => Promise<void>;
  syncChatGPTCatalogModels: (models: readonly { slug: string; displayName: string }[]) => void;
  completeCodexLogin: (providerId: string) => Promise<void>;
  dismissNotice: () => void;
  dismissSaveError: () => void;
};

type Args = {
  modelConfig: ModelConfig;
  setModelConfig: (config: ModelConfig) => Promise<void>;
  /** t 支持原生 {var} 插值（useI18n 同签名）——CR-25：弃手拼 replace。 */
  t: (key: string, vars?: Record<string, string | number>) => string;
};

function cliConnectionKey(draft: KeyDraft): string {
  return JSON.stringify([
    draft.id,
    draft.protocol,
    draft.cliExecutable.trim(),
    draft.cliConfigRef.trim(),
  ]);
}

function mergeModelsIntoDraft(
  prev: KeyDraft,
  models: RemoteModel[],
  options?: { autoEnableAntigravity?: boolean },
): KeyDraft {
  if (prev.decision) return prev;
  const freshById = new Map(models.map((m) => [m.id, m]));
  const merged: KeyDraftModel[] = prev.models.map((existing) => {
    const fresh = freshById.get(existing.id);
    if (!fresh || (prev.protocol === 'codex-cli' && existing.capability !== 'image'))
      return existing;
    return {
      ...existing,
      alias: fresh.alias.trim() || existing.id,
      capability: fresh.capability,
      imageApi:
        prev.protocol === 'openai-compatible' && fresh.capability === 'image'
          ? existing.imageApi
          : undefined,
    };
  });
  const existingIds = new Set(prev.models.map((m) => m.id));
  const shouldAutoEnableNew = Boolean(
    options?.autoEnableAntigravity &&
      prev.protocol === 'antigravity-cli' &&
      !prev.id &&
      prev.models.length === 0,
  );
  for (const m of models) {
    const trimmedId = m.id.trim();
    if (trimmedId && !existingIds.has(trimmedId)) {
      existingIds.add(trimmedId);
      const alias = m.alias.trim() || trimmedId;
      merged.push({
        id: trimmedId,
        alias,
        capability: m.capability,
        enabled: shouldAutoEnableNew && shouldAutoEnableAntigravityModel({ id: trimmedId, alias }),
        defaults: emptyModelDefaults(),
        extraBody: '',
        pricing: emptyModelPricing(),
      });
    }
  }
  return { ...prev, models: merged };
}

export function useModelLibrary({
  modelConfig,
  setModelConfig,
  t,
}: Args): ModelLibraryState & ModelLibraryActions {
  const appendOutputEntry = useAppStore((s) => s.appendOutputEntry);
  const loadModelConfig = useAppStore((s) => s.loadModelConfig);
  const [draft, setDraft] = useState<KeyDraft>(emptyKeyDraft());
  const [cleanBaseline, setCleanBaseline] = useState<ApiKeyEntry | undefined>(undefined);
  const cleanBaselineRef = useRef<ApiKeyEntry | undefined>(undefined);
  cleanBaselineRef.current = cleanBaseline;
  const [cleanCreateSnapshot, setCleanCreateSnapshot] = useState<string | null>(null);
  const cleanCreateSnapshotRef = useRef<string | null>(null);
  cleanCreateSnapshotRef.current = cleanCreateSnapshot;
  const [remoteModels, setRemoteModels] = useState<RemoteModel[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [editorMode, setEditorMode] = useState<'idle' | 'creating' | 'editing'>('idle');
  const [cliLoginHint, setCliLoginHint] = useState(false);
  const [cliDiscovery, setCliDiscovery] = useState<CliDiscoveryResult | null>(null);
  const discoveryVersion = useRef(0);
  const discoveryMounted = useRef(true);
  const lastDiscoveryKey = useRef<string | null>(null);
  const initialCreateProtocolRef = useRef<ModelProtocol>('openai-compatible');
  const initialCreateNameRef = useRef('');
  const confirmedCodexImageSelection = useRef<string | null>(null);
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  const cliRefresh = useRef(refreshCliModels);
  cliRefresh.current = refreshCliModels;
  const connectionKey = cliConnectionKey(draft);
  const canDiscoverCodexImages =
    draft.protocol !== 'codex-cli' ||
    confirmedCodexImageSelection.current === connectionKey ||
    modelConfig.keys.some(
      (key) =>
        key.id === draft.id &&
        cliConnectionKey(keyToDraft(key)) === connectionKey &&
        (key.models.length === 0 || key.models.some((model) => model.capability === 'image')),
    );

  useEffect(() => {
    if (
      editorMode === 'idle' ||
      !isCliProtocol(draft.protocol) ||
      lastDiscoveryKey.current === connectionKey ||
      !canDiscoverCodexImages
    )
      return;
    // A path being typed is a single connection edit; defer its process probe until input settles.
    const timer = setTimeout(() => {
      if (lastDiscoveryKey.current !== connectionKey) void cliRefresh.current(true);
    }, 250);
    return () => clearTimeout(timer);
  }, [connectionKey, draft.protocol, editorMode, canDiscoverCodexImages]);
  useEffect(() => {
    discoveryMounted.current = true;
    return () => {
      discoveryMounted.current = false;
      discoveryVersion.current += 1;
    };
  }, []);

  const localizedAgyName = t(PROTOCOL_LABEL_KEYS['antigravity-cli']);
  const antigravityProviderName =
    localizedAgyName && localizedAgyName !== PROTOCOL_LABEL_KEYS['antigravity-cli']
      ? localizedAgyName
      : 'Antigravity CLI';
  useAntigravityAutoProvision({
    enabled: editorMode === 'idle',
    modelConfig,
    setModelConfig,
    providerName: antigravityProviderName,
    delayMs: 250,
  });

  const keys = modelConfig.keys;

  const selectedKey = useMemo(
    () => (draft.id ? (keys.find((k) => k.id === draft.id) ?? null) : null),
    [keys, draft.id],
  );
  const effectiveBaseline =
    editorMode === 'editing' ? (cleanBaseline ?? selectedKey ?? undefined) : undefined;
  const dirty =
    editorMode === 'creating' && cleanCreateSnapshot !== null
      ? JSON.stringify(draft) !== cleanCreateSnapshot
      : isKeyDirty(draft, effectiveBaseline);
  const pendingDeleteKey = useMemo(
    () => (pendingDeleteId ? (keys.find((k) => k.id === pendingDeleteId) ?? null) : null),
    [pendingDeleteId, keys],
  );

  /** 任何草稿编辑：上一次的保存结果（已保存 / 被拒提示）不再代表当前内容。 */
  function touch() {
    setJustSaved(false);
    setSaveError(null);
  }

  function updateDraft(values: Partial<KeyDraft>) {
    touch();
    if (
      values.protocol !== undefined ||
      values.cliExecutable !== undefined ||
      values.cliConfigRef !== undefined ||
      Object.hasOwn(values, 'decision') ||
      values.baseUrl !== undefined ||
      values.apiKey !== undefined
    ) {
      discoveryVersion.current += 1;
      lastDiscoveryKey.current = null;
      setCliDiscovery(null);
      setCliLoginHint(false);
      setRefreshError(null);
      setRefreshing(false);
      setNotice(null);
      setRemoteModels([]);
    }
    setDraft((prev) => {
      const next = updateDecisionDraft(prev, values);
      if (prev.decision || next.decision) return next;
      if (values.protocol !== undefined && values.protocol !== 'openai-compatible') {
        next.models = next.models.map((model) => ({ ...model, imageApi: undefined }));
      }
      if (
        values.protocol !== undefined &&
        values.protocol !== prev.protocol &&
        (values.protocol === 'openai-chatgpt' || prev.protocol === 'openai-chatgpt')
      ) {
        return {
          ...next,
          id: values.protocol === 'openai-chatgpt' ? next.id : selectedKey ? selectedKey.id : null,
          apiKey: '',
          baseUrl: '',
          google: undefined,
          googleQualification: undefined,
          cliExecutable: '',
          cliConfigRef: '',
          customHeaders: [],
          timeoutSeconds: '',
          streamingDisabled: false,
          verifySsl: false,
          models: [],
        };
      }
      if (
        values.protocol !== undefined &&
        values.protocol !== prev.protocol &&
        (isGoogleProtocol(values.protocol) || isGoogleProtocol(prev.protocol))
      ) {
        return {
          ...next,
          google: undefined,
          googleQualification: undefined,
          apiKey: '',
          baseUrl: '',
          models: [],
        };
      }
      // A CLI transition must not relabel another provider's roster; preserve existing HTTP editing.
      return values.protocol !== undefined &&
        values.protocol !== prev.protocol &&
        (isCliProtocol(values.protocol) || isCliProtocol(prev.protocol))
        ? { ...next, models: [] }
        : next;
    });
  }

  function updateModelEntry(index: number, values: Partial<KeyDraftModel>) {
    if (
      isCliProtocol(draft.protocol) &&
      values.defaults &&
      values.defaults.maxOutputTokens !== draft.models[index]?.defaults.maxOutputTokens &&
      values.defaults.maxOutputTokens.trim() &&
      (refreshing ||
        !cliModelOutputLimitSupported(draft, draft.models[index]?.id ?? '', cliDiscovery))
    )
      return;
    if (
      values.enabled === true &&
      isCliProtocol(draft.protocol) &&
      (refreshing ||
        !cliDiscovery?.models.some(
          (model) =>
            model.id === draft.models[index]?.id &&
            (model.availability === 'catalog' ||
              (cliDiscovery.status === 'ready' && model.availability === 'available')),
        ))
    )
      return;
    touch();
    setDraft((prev) => {
      const models = [...prev.models];
      const model = { ...models[index]!, ...values };
      if (prev.decision) {
        model.capability = 'decision';
        model.extraBody = '';
      } else if (model.capability === 'decision') return prev;
      if (prev.protocol !== 'openai-compatible' || model.capability !== 'image') {
        model.imageApi = undefined;
      }
      models[index] = model;
      return { ...prev, models };
    });
  }

  function removeModelEntry(index: number) {
    touch();
    setDraft((prev) => ({
      ...prev,
      models: prev.models.filter((_, i) => i !== index),
    }));
  }

  function resetTransient() {
    discoveryVersion.current += 1;
    lastDiscoveryKey.current = null;
    setCliDiscovery(null);
    setRefreshing(false);
    setRemoteModels([]);
    setRefreshError(null);
    setNotice(null);
    setSaveError(null);
    setJustSaved(false);
    setCliLoginHint(false);
  }

  function startNewKey(
    initialProtocol?: ModelProtocol,
    options?: { initialName?: string; startClean?: boolean },
  ) {
    const proto = initialProtocol ?? 'openai-compatible';
    const initialName = options?.initialName ?? '';
    initialCreateProtocolRef.current = proto;
    initialCreateNameRef.current = initialName;
    const nextDraft =
      initialProtocol || initialName
        ? { ...emptyKeyDraft(), protocol: proto, name: initialName }
        : emptyKeyDraft();
    setDraft(nextDraft);
    setCleanBaseline(undefined);
    cleanBaselineRef.current = undefined;
    const snap = options?.startClean ? JSON.stringify(nextDraft) : null;
    setCleanCreateSnapshot(snap);
    cleanCreateSnapshotRef.current = snap;
    setEditorMode('creating');
    resetTransient();
  }

  function selectKey(key: ApiKeyEntry) {
    setDraft(keyToDraft(key));
    setCleanBaseline(key);
    cleanBaselineRef.current = key;
    setCleanCreateSnapshot(null);
    cleanCreateSnapshotRef.current = null;
    setEditorMode('editing');
    resetTransient();
  }

  function backToList() {
    initialCreateProtocolRef.current = 'openai-compatible';
    initialCreateNameRef.current = '';
    setDraft(emptyKeyDraft());
    setCleanBaseline(undefined);
    cleanBaselineRef.current = undefined;
    setCleanCreateSnapshot(null);
    cleanCreateSnapshotRef.current = null;
    setEditorMode('idle');
    resetTransient();
  }

  function discardDraft() {
    if (selectedKey) {
      setDraft(keyToDraft(selectedKey));
      setCleanBaseline(selectedKey);
      cleanBaselineRef.current = selectedKey;
    } else {
      const fresh = {
        ...emptyKeyDraft(),
        protocol: initialCreateProtocolRef.current,
        name: initialCreateNameRef.current,
      };
      setDraft(fresh);
      if (cleanCreateSnapshotRef.current !== null) {
        const snap = JSON.stringify(fresh);
        setCleanCreateSnapshot(snap);
        cleanCreateSnapshotRef.current = snap;
      }
    }
    resetTransient();
  }

  async function applyDraft(): Promise<boolean> {
    const id = draft.id ?? nextKeyId(keys);

    const issue = findKeyDraftIssue(draft, selectedKey ?? undefined);
    if (issue) {
      rejectApply(t(issue.key, localizeIssueVars(issue.vars, t)));
      return false;
    }

    if (isCliProtocol(draft.protocol)) {
      const unsupported = draft.models.find(
        (model) =>
          model.defaults.maxOutputTokens.trim() &&
          (refreshing || !cliModelOutputLimitSupported(draft, model.id, cliDiscovery)),
      );
      if (unsupported) {
        rejectApply(t('settings.cliOutputLimitNeedsSupport', { model: unsupported.id }));
        return false;
      }
    }

    const newKey = draftToKey(draft, id);

    // Official device-code login binds a saved, clean connection. Persist its
    // unconfigured target first; only later catalog discovery can add models.
    const codexLoginTarget = newKey.protocol === 'codex-cli' && !newKey.cliConfigRef;
    if (newKey.models.length === 0 && !codexLoginTarget) {
      rejectApply(t('settings.noModelsWarning'));
      return false;
    }

    const updatedKeys = keys.some((k) => k.id === id)
      ? keys.map((k) => (k.id === id ? newKey : k))
      : [...keys, newKey];
    const cliReady =
      !isCliProtocol(newKey.protocol) ||
      cliDiscovery?.status === 'ready' ||
      cliDiscovery?.status === 'catalog';
    const nextConfig = autoFillBlankPrimaryTaskSlots(
      { ...modelConfig, keys: updatedKeys },
      newKey,
      { cliReady, previousKeys: keys },
    );
    const enhancedCheck = validateEnhancedGenerationDraft(
      nextConfig,
      nextConfig.enhancedGeneration,
    );
    if (!enhancedCheck.ok) {
      rejectApply(formatEnhancedGenerationRejection(enhancedCheck.issues, t));
      return false;
    }
    if (!validateDecisionRoutingDraft(nextConfig, nextConfig.decisionRouting).ok) {
      rejectApply(t('modelRoles.decisionRoutingInvalid'));
      return false;
    }

    // Preserve top-level designations across key edits; roll back optimistic modelConfig on IPC failure.
    try {
      await setModelConfig(nextConfig);
    } catch (error) {
      if (useAppStore.getState().modelConfig === nextConfig) useAppStore.setState({ modelConfig });
      const message = error instanceof Error ? error.message : String(error);
      appendOutputEntry({
        scope: 'model',
        level: 'error',
        message: 'Model config save rejected',
        detail: message,
      });
      const vaultMessage = resolveSecretVaultErrorMessage(error, t);
      rejectApply(
        vaultMessage ??
          (/\bcodex-(?:login-publication-(?:uncertain|unavailable)|dedicated-publication-[a-z0-9-]+)\b/.test(
            message,
          )
            ? (managedCodexErrorMessage(message, t) ?? t('settings.modelSaveRejected'))
            : t('settings.modelSaveRejected')),
      );
      return false;
    }
    if (newKey.protocol === 'antigravity-cli') {
      clearAntigravityAutoProvisionDismissed();
      clearAntigravityKeyAutoProvisioned(newKey.id);
    }
    if (isCliProtocol(newKey.protocol)) {
      invalidateCliDiscoverySnapshotCache(newKey.id, { forceRefresh: false });
      invalidateCliDiscoverySnapshotCache(newKey.protocol, { forceRefresh: false });
    }
    // A confirmed older save must not restore an existing provider's old
    // reference or overwrite edits made while its persistence was awaiting.
    if (currentDraft.current !== draft) return true;
    setDraft(keyToDraft(newKey));
    setCleanBaseline(newKey);
    cleanBaselineRef.current = newKey;
    setCleanCreateSnapshot(null);
    cleanCreateSnapshotRef.current = null;
    if (isCliProtocol(newKey.protocol) && cliDiscovery)
      lastDiscoveryKey.current = cliConnectionKey(keyToDraft(newKey));
    setEditorMode('editing');
    setSaveError(null);
    setJustSaved(true);
    return true;
  }

  function requestDelete(id: string) {
    setPendingDeleteId(id);
  }

  function cancelDelete() {
    setPendingDeleteId(null);
  }

  async function confirmDelete() {
    if (!pendingDeleteId) return;
    const deletedKey = keys.find((k) => k.id === pendingDeleteId);
    const updatedKeys = keys.filter((k) => k.id !== pendingDeleteId);
    const nextConfig = { ...modelConfig, keys: updatedKeys };
    const enhancedCheck = validateEnhancedGenerationDraft(
      nextConfig,
      nextConfig.enhancedGeneration,
    );
    if (!enhancedCheck.ok) {
      rejectApply(formatEnhancedGenerationRejection(enhancedCheck.issues, t));
      return;
    }
    if (!validateDecisionRoutingDraft(nextConfig, nextConfig.decisionRouting).ok) {
      rejectApply(t('modelRoles.decisionRoutingInvalid'));
      return;
    }
    const isDeletingLastAntigravity =
      deletedKey?.protocol === 'antigravity-cli' &&
      !updatedKeys.some((k) => k.protocol === 'antigravity-cli');
    const wasAntigravityDismissed = isDeletingLastAntigravity
      ? isAntigravityAutoProvisionDismissed()
      : false;
    // 在同步乐观更新 Zustand 前先落 dismissed 标记，阻断 App 0ms useAntigravityAutoProvision 回弹竞态；
    // 若落盘失败且原先未 dismissed，则在 catch 中精确回滚。
    if (isDeletingLastAntigravity) {
      markAntigravityAutoProvisionDismissed();
    }
    // 删除即落盘；其余指派保留（失效引用由用户重选），落盘失败时回滚 modelConfig。
    try {
      await setModelConfig(nextConfig);
      if (deletedKey?.protocol === 'antigravity-cli') {
        clearAntigravityKeyAutoProvisioned(deletedKey.id);
      }
      if (deletedKey && isCliProtocol(deletedKey.protocol)) {
        invalidateCliDiscoverySnapshotCache(deletedKey.id, { forceRefresh: false });
      }
    } catch (error) {
      if (useAppStore.getState().modelConfig === nextConfig) useAppStore.setState({ modelConfig });
      if (isDeletingLastAntigravity && !wasAntigravityDismissed) {
        clearAntigravityAutoProvisionDismissed();
      }
      const message = error instanceof Error ? error.message : String(error);
      appendOutputEntry({
        scope: 'model',
        level: 'error',
        message: 'Model config save rejected',
        detail: message,
      });
      if (
        /\bcodex-(?:login-publication-(?:uncertain|unavailable)|dedicated-publication-[a-z0-9-]+)\b/.test(
          message,
        )
      ) {
        setSaveError(managedCodexErrorMessage(message, t) ?? t('settings.modelSaveRejected'));
      }
      return;
    }
    setPendingDeleteId(null);
    if (draft.id === pendingDeleteId) {
      backToList();
    }
  }

  function mergeDiscoveredModels(
    models: RemoteModel[],
    options?: { preserveCleanState?: boolean; autoEnableAntigravity?: boolean },
  ) {
    if (!options?.preserveCleanState) {
      touch();
    }
    const mergeOpts = { autoEnableAntigravity: options?.autoEnableAntigravity };
    if (options?.preserveCleanState) {
      const latestBefore = currentDraft.current;
      const wasCleanCreate =
        cleanCreateSnapshotRef.current !== null &&
        JSON.stringify(latestBefore) === cleanCreateSnapshotRef.current;
      const baseKey =
        cleanBaselineRef.current ??
        (latestBefore.id ? keys.find((k) => k.id === latestBefore.id) : undefined);
      const wasCleanEdit =
        cleanCreateSnapshotRef.current === null &&
        baseKey !== undefined &&
        !isKeyDirty(latestBefore, baseKey);
      const nextCleanDraft = mergeModelsIntoDraft(latestBefore, models, mergeOpts);
      if (wasCleanCreate) {
        const snap = JSON.stringify(nextCleanDraft);
        setCleanCreateSnapshot(snap);
        cleanCreateSnapshotRef.current = snap;
      } else if (wasCleanEdit && baseKey) {
        const nextBaseline: ApiKeyEntry = {
          ...baseKey,
          models: draftToKey(nextCleanDraft, baseKey.id).models,
        };
        setCleanBaseline(nextBaseline);
        cleanBaselineRef.current = nextBaseline;
      }
    }
    setDraft((prev) => mergeModelsIntoDraft(prev, models, mergeOpts));
    // CR-25：t() 原生 {count} 插值（弃手拼 replace）。
    setNotice(t('settings.modelsRefreshed', { count: models.length }));
  }

  function syncChatGPTCatalogModels(
    catalogModels: readonly { slug: string; displayName: string }[],
  ) {
    if (currentDraft.current.decision) return;
    const models: RemoteModel[] = catalogModels.map((m) => ({
      id: m.slug,
      alias: m.displayName,
      capability: 'text',
    }));
    setRemoteModels(models);
    mergeDiscoveredModels(models);
  }

  async function refreshModels() {
    if (draft.decision) {
      setRefreshing(false);
      setRefreshError(t('settings.decisionManualModelsOnly'));
      return;
    }
    if (draft.protocol === 'openai-chatgpt') {
      const version = ++discoveryVersion.current;
      setRefreshing(true);
      setRefreshError(null);
      setNotice(null);
      try {
        const res = await chatGPTApi.refreshChatGPTModels();
        if (
          !discoveryMounted.current ||
          version !== discoveryVersion.current ||
          currentDraft.current.decision ||
          currentDraft.current.protocol !== 'openai-chatgpt'
        )
          return;
        if (!res.ok || res.snapshot.catalog.status === 'error') {
          const errKey = res.ok ? (res.snapshot.catalog.error ?? 'operation-failed') : res.error;
          setRefreshError(t(`settings.chatgpt.errors.${errKey}`));
          return;
        }
        const selectedConn = res.snapshot.connections.find(
          (c) => c.connectionId === res.snapshot.selectedConnectionId,
        );
        if (selectedConn) {
          setDraft((prev) => ({
            ...prev,
            id: selectedConn.connectionId,
            name: prev.name.trim() || `ChatGPT (${selectedConn.email ?? selectedConn.label})`,
          }));
        }
        const models: RemoteModel[] = res.snapshot.catalog.models.map((m) => ({
          id: m.slug,
          alias: m.displayName,
          capability: 'text',
        }));
        setRemoteModels(models);
        mergeDiscoveredModels(models);
      } catch (error) {
        if (
          !discoveryMounted.current ||
          version !== discoveryVersion.current ||
          currentDraft.current.decision ||
          currentDraft.current.protocol !== 'openai-chatgpt'
        )
          return;
        const message = error instanceof Error ? error.message : String(error);
        appendOutputEntry({
          scope: 'model',
          level: 'error',
          message: 'ChatGPT model list request failed',
          detail: message,
        });
        setRefreshError(t('settings.chatgpt.errors.operation-failed'));
      } finally {
        if (discoveryMounted.current && version === discoveryVersion.current) setRefreshing(false);
      }
      return;
    }
    if (isCliProtocol(draft.protocol)) {
      await refreshCliModels();
      return;
    }
    if (isGoogleProtocol(draft.protocol)) {
      // This is an explicit local catalog, not an account entitlement probe.
      mergeDiscoveredModels(
        ['gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'].map((id) => ({
          id,
          ...resolveModelInfo(id),
        })),
      );
      setNotice(t('settings.googleLocalCatalog'));
      return;
    }
    if (!draft.baseUrl || (!draft.apiKey && !draft.id && !isLocalLoopbackBaseUrl(draft.baseUrl))) {
      setRefreshError(t('settings.missingUrlOrKey'));
      return;
    }
    setRefreshing(true);
    setRefreshError(null);
    setNotice(null);
    const version = ++discoveryVersion.current;
    try {
      const draftHeaders = draftCustomHeadersRecord(draft);
      const models = await loadRemoteModels(
        draft.id && !draft.apiKey
          ? {
              keyId: draft.id,
              protocol: draft.protocol,
              baseUrl: draft.baseUrl,
              customHeaders: draftHeaders ?? {},
              verifySsl: Boolean(draft.verifySsl),
            }
          : {
              protocol: draft.protocol,
              apiKey: draft.apiKey,
              baseUrl: draft.baseUrl,
              ...(draftHeaders ? { customHeaders: draftHeaders } : {}),
              ...(draft.verifySsl ? { verifySsl: true } : {}),
            },
      );
      if (
        !discoveryMounted.current ||
        version !== discoveryVersion.current ||
        currentDraft.current.decision
      )
        return;
      setRemoteModels(models);
      mergeDiscoveredModels(models);
    } catch (error) {
      if (
        !discoveryMounted.current ||
        version !== discoveryVersion.current ||
        currentDraft.current.decision
      )
        return;
      const message = error instanceof Error ? error.message : String(error);
      appendOutputEntry({
        scope: 'model',
        level: 'error',
        message: 'Model list request failed',
        detail: message,
      });
      if (message.includes('BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY')) {
        const display = `${t('settings.unsavedHint')} — ${t('settings.missingUrlOrKey')}`;
        setRefreshError(display);
        useToastStore
          .getState()
          .showToast(`${t('settings.refreshFailed')} — ${display}`, 'error', 6000);
      } else {
        setRefreshError(message);
      }
    } finally {
      if (discoveryMounted.current && version === discoveryVersion.current) setRefreshing(false);
    }
  }

  function refreshCliModels(isAutoProbe = false): Promise<void> {
    const source = currentDraft.current;
    if (!discoveryMounted.current || !isCliProtocol(source.protocol)) return Promise.resolve();
    const sourceKey = cliConnectionKey(source);
    const version = ++discoveryVersion.current;
    lastDiscoveryKey.current = sourceKey;
    setRefreshing(true);
    setRefreshError(null);
    setNotice(null);
    setCliLoginHint(false);
    // The renderer cannot cancel an issued metadata read. Dispatch the current
    // intent independently; version/source guards reject obsolete completions.
    return runCliDiscovery(source, sourceKey, version, isAutoProbe);
  }

  async function runCliDiscovery(
    source: KeyDraft,
    sourceKey: string,
    version: number,
    isAutoProbe = false,
  ) {
    if (!isCliProtocol(source.protocol)) return;
    try {
      if (
        source.protocol === 'codex-cli' &&
        confirmedCodexImageSelection.current !== sourceKey &&
        !modelConfig.keys.some(
          (key) =>
            key.id === source.id &&
            cliConnectionKey(keyToDraft(key)) === sourceKey &&
            (key.models.length === 0 || key.models.some((model) => model.capability === 'image')),
        )
      ) {
        throw new Error('codex-image-save-selection-first');
      }
      if (!isAutoProbe) {
        invalidateCliDiscoverySnapshotCache(source.id ?? source.protocol, { forceRefresh: true });
      }
      const result =
        source.protocol === 'codex-cli' && source.id
          ? await discoverCodexImageModels({ providerId: source.id })
          : await discoverCliProvider({
              protocol: source.protocol,
              ...(source.cliExecutable.trim() ? { executable: source.cliExecutable.trim() } : {}),
              ...(source.cliConfigRef.trim() ? { configRef: source.cliConfigRef.trim() } : {}),
              ...(!isAutoProbe ? { forceRefresh: true } : {}),
            });
      if (
        !discoveryMounted.current ||
        version !== discoveryVersion.current ||
        cliConnectionKey(currentDraft.current) !== sourceKey
      )
        return;
      setCliDiscovery(result);
      setCliLoginHint(result.status === 'not-authenticated');
      // Catalog entries can be configured while login and execution readiness remain independent.
      const models: RemoteModel[] = result.models.map((model) => ({
        id: model.id,
        alias: model.name,
        capability: source.protocol === 'codex-cli' ? 'image' : 'text',
      }));
      setRemoteModels(models);
      if (result.detail) {
        appendOutputEntry({
          scope: 'model',
          level: 'error',
          message: 'CLI discovery detail',
          detail: result.detail,
        });
      }
      // Discovery is status, not an authored path override. Empty input keeps
      // automatic installation selection; ProviderDetail shows the resolved path.
      const autoEnableAntigravity =
        source.protocol === 'antigravity-cli' &&
        (result.status === 'ready' || result.status === 'catalog');
      mergeDiscoveredModels(models, { preserveCleanState: isAutoProbe, autoEnableAntigravity });
      setNotice(t('settings.cliCatalogRefreshed', { count: models.length }));
      if (result.status === 'not-installed') setRefreshError(t('settings.cliExecutableNotFound'));
      if (result.status === 'unsupported-version') {
        setRefreshError(
          (result.protocol === 'antigravity-cli'
            ? antigravityAcpDiagnosticMessage(result.detail, t)
            : undefined) ?? t('settings.cliUnsupportedVersion'),
        );
      }
      if (result.status === 'unavailable')
        setRefreshError(
          (result.protocol === 'codex-cli'
            ? managedCodexErrorMessage(result.detail, t)
            : result.protocol === 'antigravity-cli'
              ? antigravityAcpDiagnosticMessage(result.detail, t)
              : undefined) ?? t('settings.cliUnavailable'),
        );
      if (result.protocol === 'codex-cli' && result.status === 'not-authenticated') {
        setRefreshError(managedCodexErrorMessage(result.detail, t) ?? null);
      }
    } catch (error) {
      if (
        !discoveryMounted.current ||
        version !== discoveryVersion.current ||
        cliConnectionKey(currentDraft.current) !== sourceKey
      )
        return;
      // Failed refresh cannot leave a previous ready snapshot presented as current availability.
      setCliDiscovery(null);
      const message = error instanceof Error ? error.message : String(error);
      appendOutputEntry({
        scope: 'model',
        level: 'error',
        message: 'CLI model list request failed',
        detail: message,
      });
      setRefreshError(t('settings.cliDiscoveryFailed'));
    } finally {
      if (discoveryMounted.current && version === discoveryVersion.current) setRefreshing(false);
    }
  }

  function dismissNotice() {
    setNotice(null);
  }

  async function completeCodexLogin(providerId: string) {
    const source = currentDraft.current;
    if (source.id !== providerId || source.protocol !== 'codex-cli') return;
    const sourceKey = cliConnectionKey(source);
    const config = await loadModelConfig();
    if (cliConnectionKey(currentDraft.current) !== sourceKey) return;
    const saved = config?.keys.find((key) => key.id === providerId && key.protocol === 'codex-cli');
    if (!saved?.cliConfigRef?.startsWith('codex-dedicated:v1:'))
      throw new Error('codex-login-stale-selection');
    confirmedCodexImageSelection.current = cliConnectionKey(keyToDraft(saved));
    discoveryVersion.current += 1;
    lastDiscoveryKey.current = null;
    setCliDiscovery(null);
    // Login owns only the opaque connection reference. Keep name/model edits
    // made during readback, while a deliberate connection edit remains final.
    setDraft((latest) =>
      cliConnectionKey(latest) === sourceKey
        ? { ...latest, cliConfigRef: saved.cliConfigRef! }
        : latest,
    );
    setJustSaved(currentDraft.current === source);
  }

  function dismissSaveError() {
    setSaveError(null);
  }

  /**
   * 保存被拒必须「看得见」（R10）。W9 起提示显示在详情页底部固定操作条正上方——就在
   * 「保存」按钮旁、始终在视口内，因此不再另发 toast（旧版提示条在长编辑器顶部，才需要
   * toast 兜底）。原始诊断信息仍由调用点写入输出日志。
   */
  function rejectApply(message: string): void {
    setJustSaved(false);
    setSaveError(message);
  }

  return {
    draft,
    selectedKey,
    editorMode,
    dirty,
    remoteModels,
    refreshing,
    refreshError,
    notice,
    saveError,
    justSaved,
    pendingDeleteId,
    pendingDeleteKey,
    cliLoginHint,
    cliDiscovery,
    updateDraft,
    updateModelEntry,
    removeModelEntry,
    startNewKey,
    selectKey,
    backToList,
    discardDraft,
    applyDraft,
    requestDelete,
    cancelDelete,
    confirmDelete,
    refreshModels,
    syncChatGPTCatalogModels,
    completeCodexLogin,
    dismissNotice,
    dismissSaveError,
  };
}
