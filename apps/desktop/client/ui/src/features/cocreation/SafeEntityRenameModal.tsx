import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_CARD_PRESET_PACKS,
  createEmptyCardSchemaSpec,
  normalizeCardCategoryId,
  type CardSchemaSpec,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Divider,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Select,
} from '../../shared/components/fluent';
import { AppDialog, EmptyState, LoadingState, showAppToast } from '../../shared/components/shells';
import { cardSchemaApi, hasCardSchemaBridge } from '../../shared/api/cardSchema';
import {
  executeEntityRename,
  hasSafeRenameAndUndoBridge,
  previewEntityRename,
  undoEntityRename,
  type EntityRenamePreviewDto,
  type ExecuteEntityRenameIpcResult,
  type RenamableEntityKindDto,
  type UndoEntityRenameIpcResult,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { refreshProjectDocument } from '../../shared/store/projectSubscription';
import { normalizePath } from '../../shared/utils/paths';
import {
  localizeCocreationError,
  localizeEntityKind,
  localizeRenameDiagnostic,
  localizeTargetKind,
  toRenamableEntityKind,
} from './helpers';
import './cocreation.css';

function inferAdultUnlockedFromProject(
  project: unknown,
  writingRulesProfile?: string | null,
): boolean {
  const profile =
    typeof writingRulesProfile === 'string' ? writingRulesProfile.trim().toLowerCase() : '';
  if (profile === 'adult_native_r18' || profile === 'dual_track_hybrid' || profile === 'r18')
    return true;
  const proj = project as
    | {
        projectContentMode?: unknown;
        contentMode?: unknown;
        contentRating?: { mode?: unknown; r18?: unknown };
        ratingMode?: unknown;
      }
    | null
    | undefined;
  if (!proj || typeof proj !== 'object') return false;
  if (
    proj.projectContentMode === 'adult_native_r18' ||
    proj.projectContentMode === 'dual_track_hybrid' ||
    proj.projectContentMode === 'r18'
  )
    return true;
  if (
    proj.contentMode === 'adult_native_r18' ||
    proj.contentMode === 'dual_track_hybrid' ||
    proj.contentMode === 'r18'
  )
    return true;
  if (Boolean(proj.contentRating?.r18)) return true;
  const legacyMode = proj.contentRating?.mode ?? proj.ratingMode;
  return (
    legacyMode === 'adult_native_r18' || legacyMode === 'dual_track_hybrid' || legacyMode === 'r18'
  );
}

function isAdultRestrictedCardObj(
  obj: Record<string, unknown>,
  adultCategoryIds: ReadonlySet<string>,
): boolean {
  if (
    obj.adultOnly === true ||
    obj.ratingScope === 'adult_only' ||
    obj.rating_scope === 'adult_only'
  )
    return true;
  return (
    typeof obj.customCategory === 'string' &&
    adultCategoryIds.has(normalizeCardCategoryId(obj.customCategory))
  );
}

export interface RenameEntityCandidate {
  readonly id: string;
  readonly name: string;
  readonly kind?: RenamableEntityKindDto;
  readonly adultOnly?: boolean;
  readonly ratingScope?: string;
  readonly customCategory?: string;
}

export interface SafeEntityRenameModalProps {
  open: boolean;
  onClose: () => void;
  projectPath?: string;
  sessionId?: string;
  initialEntity?: RenameEntityCandidate | null;
  candidates?: readonly RenameEntityCandidate[];
  adultUnlocked?: boolean;
  cardSchema?: CardSchemaSpec;
  readOnly?: boolean;
  onCompleted?: () => void;
}

type RenameStep = 1 | 2 | 3;

export function SafeEntityRenameModal({
  open,
  onClose,
  projectPath: explicitProjectPath,
  sessionId: explicitSessionId,
  initialEntity = null,
  candidates: explicitCandidates,
  adultUnlocked: explicitAdultUnlocked,
  cardSchema: explicitCardSchema,
  readOnly = false,
  onCompleted,
}: SafeEntityRenameModalProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const rawAssetCards = useAppStore((s) => s.creativeFields.asset_cards);
  const inferredAdultUnlocked = useAppStore((s) => {
    const normKey = s.currentProject?.path
      ? normalizeProjectPathForCompare(s.currentProject.path)
      : '';
    const rulesProfile = normKey
      ? s.projectWritingRulesByPath?.[normKey]?.bookDistributionProfile
      : undefined;
    return inferAdultUnlockedFromProject(s.currentProject, rulesProfile);
  });
  const { t } = useI18n(storeLocale);

  const projectPath = explicitProjectPath ?? storeProjectPath;
  // Strictly preserve author-direct GUI semantics: only bind `sessionId` when explicitly provided.
  const sessionId = explicitSessionId;
  const bridgeReady = hasSafeRenameAndUndoBridge();

  const [loadedSchema, setLoadedSchema] = useState<CardSchemaSpec>(() =>
    createEmptyCardSchemaSpec(),
  );
  const [loadedAdultUnlocked, setLoadedAdultUnlocked] = useState<boolean | null>(null);

  useEffect(() => {
    setLoadedSchema(createEmptyCardSchemaSpec());
    setLoadedAdultUnlocked(null);
    if (!open || !projectPath || !hasCardSchemaBridge()) return;
    let cancelled = false;
    void cardSchemaApi
      .getCardSchema({ projectPath })
      .then((res) => {
        if (cancelled || !sameProjectPath(activeProjectPathRef.current, projectPath)) return;
        setLoadedSchema(res.schema);
        setLoadedAdultUnlocked(res.adultUnlocked);
      })
      .catch(() => {
        // Fallback to inferred adultUnlocked & built-in adult category IDs.
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectPath]);

  const effectiveCardSchema = explicitCardSchema ?? loadedSchema;
  const effectiveAdultUnlocked =
    explicitAdultUnlocked ?? loadedAdultUnlocked ?? inferredAdultUnlocked;

  const adultCategoryIds = useMemo(() => {
    const ids = new Set<string>();
    for (const cat of effectiveCardSchema.customCategories) {
      if (cat.adultOnly) ids.add(normalizeCardCategoryId(cat.id));
    }
    for (const pack of BUILTIN_CARD_PRESET_PACKS) {
      for (const cat of pack.customCategories) {
        if (pack.adultOnly || cat.adultOnly) ids.add(normalizeCardCategoryId(cat.id));
      }
    }
    return ids;
  }, [effectiveCardSchema.customCategories]);

  const restrictedCardIds = useMemo(() => {
    const ids = new Set<string>();
    if (effectiveAdultUnlocked || !Array.isArray(rawAssetCards)) return ids;
    for (const raw of rawAssetCards) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      if (id && isAdultRestrictedCardObj(obj, adultCategoryIds)) ids.add(id);
    }
    return ids;
  }, [adultCategoryIds, effectiveAdultUnlocked, rawAssetCards]);

  const safeInitialEntity = useMemo<RenameEntityCandidate | null>(() => {
    if (!initialEntity) return null;
    if (!effectiveAdultUnlocked) {
      if (
        restrictedCardIds.has(initialEntity.id) ||
        isAdultRestrictedCardObj(
          initialEntity as unknown as Record<string, unknown>,
          adultCategoryIds,
        )
      ) {
        return null;
      }
    }
    return initialEntity;
  }, [adultCategoryIds, effectiveAdultUnlocked, initialEntity, restrictedCardIds]);

  const candidates = useMemo<readonly RenameEntityCandidate[]>(() => {
    if (explicitCandidates && explicitCandidates.length > 0) {
      if (effectiveAdultUnlocked) return explicitCandidates;
      return explicitCandidates.filter(
        (c) =>
          !restrictedCardIds.has(c.id) &&
          !isAdultRestrictedCardObj(c as unknown as Record<string, unknown>, adultCategoryIds),
      );
    }
    if (!Array.isArray(rawAssetCards)) return [];
    const list: RenameEntityCandidate[] = [];
    for (const raw of rawAssetCards) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      if (!id || !name) continue;
      if (!effectiveAdultUnlocked && isAdultRestrictedCardObj(obj, adultCategoryIds)) continue;
      list.push({
        id,
        name,
        kind: toRenamableEntityKind(typeof obj.type === 'string' ? obj.type : undefined),
      });
    }
    return list;
  }, [
    adultCategoryIds,
    effectiveAdultUnlocked,
    explicitCandidates,
    rawAssetCards,
    restrictedCardIds,
  ]);

  const [step, setStep] = useState<RenameStep>(1);
  const [selectedId, setSelectedId] = useState('');
  const [newName, setNewName] = useState('');
  const [preview, setPreview] = useState<EntityRenamePreviewDto | null>(null);
  const [executed, setExecuted] = useState<ExecuteEntityRenameIpcResult | null>(null);
  const [undoResult, setUndoResult] = useState<UndoEntityRenameIpcResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const opSeqRef = useRef(0);
  const activeProjectPathRef = useRef(projectPath);
  activeProjectPathRef.current = projectPath;
  const prevProjectKeyRef = useRef<string | null>(canonicalProjectKey(projectPath));

  useEffect(() => {
    const nextKey = canonicalProjectKey(projectPath);
    if (nextKey !== prevProjectKeyRef.current) {
      prevProjectKeyRef.current = nextKey;
      opSeqRef.current += 1;
      setStep(1);
      setPreview(null);
      setExecuted(null);
      setUndoResult(null);
      setBusy(false);
      setError(null);
      setNewName('');
      setSelectedId(safeInitialEntity?.id ?? candidates[0]?.id ?? '');
    }
  }, [candidates, projectPath, safeInitialEntity]);

  useEffect(
    () => () => {
      opSeqRef.current += 1;
    },
    [],
  );

  // Only reset dialog state on closed -> open transition so post-commit store refreshes
  // never wipe Step 3 receipt or the main-process undoPatch.patchId action.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      opSeqRef.current += 1;
      setStep(1);
      setPreview(null);
      setExecuted(null);
      setUndoResult(null);
      setBusy(false);
      setError(null);
      const defaultId = safeInitialEntity?.id ?? candidates[0]?.id ?? '';
      setSelectedId(defaultId);
      setNewName('');
    }
    wasOpenRef.current = open;
  }, [candidates, open, safeInitialEntity]);

  const selectedEntity = useMemo(() => {
    if (safeInitialEntity && safeInitialEntity.id === selectedId) return safeInitialEntity;
    return candidates.find((c) => c.id === selectedId) ?? safeInitialEntity ?? null;
  }, [candidates, safeInitialEntity, selectedId]);

  const makeOpGuard = useCallback((capturedPath: string) => {
    const seq = ++opSeqRef.current;
    const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
    return () =>
      seq === opSeqRef.current &&
      sameProjectPath(activeProjectPathRef.current, capturedPath) &&
      (!startedWithStoreProject ||
        sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath));
  }, []);

  const handlePreview = useCallback(async () => {
    if (!projectPath || !selectedEntity || !newName.trim() || !hasSafeRenameAndUndoBridge()) return;
    const capturedPath = projectPath;
    const isStillCurrent = makeOpGuard(capturedPath);
    setBusy(true);
    setError(null);
    try {
      const res = await previewEntityRename({
        projectPath: capturedPath,
        entityId: selectedEntity.id,
        kind: selectedEntity.kind,
        requestedName: newName.trim(),
        actor: 'author_ui',
      });
      if (!isStillCurrent()) return;
      setPreview(res);
      setStep(2);
    } catch (err) {
      if (!isStillCurrent()) return;
      setError(localizeCocreationError(err, t, 'cocreation.common.actionFailed'));
    } finally {
      if (isStillCurrent()) {
        setBusy(false);
      }
    }
  }, [makeOpGuard, newName, projectPath, selectedEntity, t]);

  const syncWorkspaceAfterRenameMutation = useCallback(
    async (targetProjectPath: string, changedRelativePaths: readonly string[]) => {
      if (!targetProjectPath) return;
      const state = useAppStore.getState();
      if (!sameProjectPath(state.currentProject?.path, targetProjectPath)) return;

      const normProject = normalizePath(targetProjectPath).replace(/\/+$/, '');
      for (const rel of changedRelativePaths) {
        if (!rel) continue;
        if (!sameProjectPath(useAppStore.getState().currentProject?.path, targetProjectPath))
          return;
        const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+/, '');
        const normTarget = normalizeProjectPathForCompare(`${normProject}/${cleanRel}`);
        const openTab = useAppStore
          .getState()
          .openFiles?.find((f) => normalizeProjectPathForCompare(f.path) === normTarget);
        if (openTab) {
          await Promise.resolve(useAppStore.getState().reloadFile?.(openTab.path)).catch(
            () => undefined,
          );
        }
      }

      if (!sameProjectPath(useAppStore.getState().currentProject?.path, targetProjectPath)) return;
      await refreshProjectDocument(useAppStore, targetProjectPath, {
        hydrate: false,
        forceFullReload: true,
      }).catch(() => undefined);
      if (!sameProjectPath(useAppStore.getState().currentProject?.path, targetProjectPath)) return;
      await Promise.resolve(useAppStore.getState().refreshWordCount?.()).catch(() => undefined);
    },
    [],
  );

  const handleExecute = useCallback(async () => {
    if (!projectPath || !preview || !selectedEntity || readOnly) return;
    if (preview.blockers.length > 0) return;
    const capturedPath = projectPath;
    const isStillCurrent = makeOpGuard(capturedPath);
    setBusy(true);
    setError(null);
    try {
      const res = await executeEntityRename({
        projectPath: capturedPath,
        ...(sessionId ? { sessionId } : {}),
        entityId: preview.entity.entityId,
        kind: selectedEntity.kind ?? toRenamableEntityKind(preview.entity.kind),
        newName: preview.newName,
        expectedBaselineHash: preview.baselineHash,
        actor: 'author_ui',
      });
      if (!isStillCurrent()) return;
      setExecuted(res);
      setStep(3);
      showAppToast({
        level: 'success',
        message: t('cocreation.rename.toast.executed', {
          files: res.changedFiles,
          replacements: res.chapterReplacements + res.structuredReplacements,
        }),
      });
      await syncWorkspaceAfterRenameMutation(
        capturedPath,
        preview.fileChanges.map((fc) => fc.filePath),
      );
      if (!isStillCurrent()) return;
      onCompleted?.();
    } catch (err) {
      if (!isStillCurrent()) return;
      const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
      setError(msg);
      showAppToast({ level: 'error', message: msg });
    } finally {
      if (isStillCurrent()) {
        setBusy(false);
      }
    }
  }, [
    makeOpGuard,
    onCompleted,
    preview,
    projectPath,
    readOnly,
    selectedEntity,
    sessionId,
    syncWorkspaceAfterRenameMutation,
    t,
  ]);

  const handleUndo = useCallback(async () => {
    if (!projectPath || !executed || readOnly) return;
    const capturedPath = projectPath;
    const isStillCurrent = makeOpGuard(capturedPath);
    setBusy(true);
    setError(null);
    try {
      const res = await undoEntityRename({
        projectPath: capturedPath,
        ...(sessionId ? { sessionId } : {}),
        patchId: executed.undoPatch.patchId,
      });
      if (!isStillCurrent()) return;
      setUndoResult(res);
      showAppToast({
        level: res.skippedFiles.length > 0 ? 'warning' : 'success',
        message:
          res.skippedFiles.length > 0
            ? t('cocreation.rename.toast.undoPartial', {
                restored: res.restoredFiles.length,
                skipped: res.skippedFiles.length,
              })
            : t('cocreation.rename.toast.undoComplete', {
                restored: res.restoredFiles.length,
              }),
      });
      if (res.ok || res.restoredFiles.length > 0) {
        await syncWorkspaceAfterRenameMutation(capturedPath, res.restoredFiles);
      }
      if (!isStillCurrent()) return;
      onCompleted?.();
    } catch (err) {
      if (!isStillCurrent()) return;
      const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
      setError(msg);
      showAppToast({ level: 'error', message: msg });
    } finally {
      if (isStillCurrent()) {
        setBusy(false);
      }
    }
  }, [
    executed,
    makeOpGuard,
    onCompleted,
    projectPath,
    readOnly,
    sessionId,
    syncWorkspaceAfterRenameMutation,
    t,
  ]);

  const blockers = useMemo(() => {
    if (!preview) return [];
    const details = preview.blockerDetails?.length
      ? preview.blockerDetails
      : preview.blockers.map((code) => ({ code }));
    return details.map((d) => localizeRenameDiagnostic(d, t));
  }, [preview, t]);

  const warnings = useMemo(() => {
    if (!preview) return [];
    const details = preview.warningDetails?.length
      ? preview.warningDetails
      : preview.warnings.map((code) => ({ code }));
    return details.map((d) => localizeRenameDiagnostic(d, t));
  }, [preview, t]);

  return (
    <AppDialog
      modalId="cocreation-safe-entity-rename-modal"
      open={open}
      onClose={onClose}
      size="lg"
      iconName="edit"
      title={t('cocreation.rename.title')}
      subtitle={t('cocreation.rename.subtitle')}
      data-testid="cocreation-safe-entity-rename-modal"
      footer={
        <>
          {step === 2 && (
            <Button disabled={busy} onClick={() => setStep(1)}>
              {t('cocreation.common.back')}
            </Button>
          )}
          <Button onClick={onClose}>{t('cocreation.common.close')}</Button>
          {step === 1 && bridgeReady && projectPath && (
            <Button
              appearance="primary"
              icon={<FluentIcon name="search" />}
              disabled={busy || !selectedEntity || !newName.trim()}
              data-testid="rename-preview-btn"
              onClick={() => void handlePreview()}
            >
              {busy ? t('cocreation.common.loading') : t('cocreation.rename.previewAction')}
            </Button>
          )}
          {step === 2 && preview && !readOnly && (
            <Button
              appearance="primary"
              icon={<FluentIcon name="check" />}
              disabled={busy || blockers.length > 0 || preview.fileChanges.length === 0}
              data-testid="rename-execute-btn"
              onClick={() => void handleExecute()}
            >
              {busy ? t('cocreation.common.saving') : t('cocreation.rename.executeAction')}
            </Button>
          )}
        </>
      }
    >
      <div className="cc-stack">
        <div className="cc-stepper" aria-label={t('cocreation.rename.stepperAria')}>
          <span className={`cc-step${step === 1 ? ' cc-step--active' : ' cc-step--done'}`}>
            1. {t('cocreation.rename.step.configure')}
          </span>
          <span
            className={`cc-step${step === 2 ? ' cc-step--active' : step > 2 ? ' cc-step--done' : ''}`}
          >
            2. {t('cocreation.rename.step.preview')}
          </span>
          <span className={`cc-step${step === 3 ? ' cc-step--active' : ''}`}>
            3. {t('cocreation.rename.step.committed')}
          </span>
        </div>

        {error && (
          <MessageBar intent="error" layout="multiline" role="alert">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}

        {!bridgeReady || !projectPath ? (
          <EmptyState
            iconName="edit"
            decorated={false}
            title={t('cocreation.common.bridgeUnavailableTitle')}
            description={t('cocreation.common.bridgeUnavailableDesc')}
          />
        ) : busy && step === 1 ? (
          <LoadingState variant="spinner" label={t('cocreation.rename.scanning')} />
        ) : step === 1 ? (
          candidates.length === 0 && !safeInitialEntity ? (
            <EmptyState
              iconName="people"
              decorated={false}
              title={t('cocreation.rename.noEntitiesTitle')}
              description={t('cocreation.rename.noEntitiesDesc')}
            />
          ) : (
            <section className="cc-surface-card cc-surface-card--opaque">
              <Field label={t('cocreation.rename.entitySelectLabel')} required>
                <Select
                  aria-label={t('cocreation.rename.entitySelectLabel')}
                  value={selectedId}
                  data-testid="rename-entity-select"
                  onChange={(_, data) => setSelectedId(data.value)}
                >
                  {safeInitialEntity && !candidates.some((c) => c.id === safeInitialEntity.id) && (
                    <option value={safeInitialEntity.id}>{safeInitialEntity.name}</option>
                  )}
                  {candidates.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </Field>
              {selectedEntity && (
                <div className="cc-row cc-row--wrap">
                  <Badge size="small" appearance="tint" color="subtle">
                    {t('cocreation.rename.currentNameBadge', { name: selectedEntity.name })}
                  </Badge>
                  {selectedEntity.kind && (
                    <Badge
                      size="small"
                      appearance="tint"
                      color="brand"
                      data-testid="rename-entity-kind-badge"
                    >
                      {localizeEntityKind(selectedEntity.kind, t)}
                    </Badge>
                  )}
                </div>
              )}
              <Field label={t('cocreation.rename.newNameLabel')} required>
                <Input
                  value={newName}
                  placeholder={t('cocreation.rename.newNamePlaceholder')}
                  data-testid="rename-new-name-input"
                  onChange={(_, data) => setNewName(data.value)}
                />
              </Field>
              <p className="cc-muted">{t('cocreation.rename.step1Hint')}</p>
            </section>
          )
        ) : step === 2 && preview ? (
          <div className="cc-stack" data-testid="rename-preview-stage">
            {blockers.length > 0 && (
              <MessageBar intent="error" layout="multiline" data-testid="rename-blockers-bar">
                <MessageBarBody>
                  <MessageBarTitle>{t('cocreation.rename.blockersTitle')}</MessageBarTitle>
                  {blockers.map((msg, idx) => (
                    <div key={idx}>{msg}</div>
                  ))}
                </MessageBarBody>
              </MessageBar>
            )}

            {warnings.length > 0 && (
              <MessageBar intent="warning" layout="multiline" data-testid="rename-warnings-bar">
                <MessageBarBody>
                  <MessageBarTitle>{t('cocreation.rename.warningsTitle')}</MessageBarTitle>
                  {warnings.map((msg, idx) => (
                    <div key={idx}>{msg}</div>
                  ))}
                </MessageBarBody>
              </MessageBar>
            )}

            <div className="cc-kpi-grid">
              <div className="cc-kpi-tile">
                <span className="cc-kpi-label">{t('cocreation.rename.kpi.files')}</span>
                <span className="cc-kpi-value">{preview.fileChanges.length}</span>
              </div>
              <div className="cc-kpi-tile">
                <span className="cc-kpi-label">{t('cocreation.rename.kpi.chapterHits')}</span>
                <span className="cc-kpi-value cc-kpi-value--accent">
                  {preview.chapterReplacementCount}
                </span>
              </div>
              <div className="cc-kpi-tile">
                <span className="cc-kpi-label">{t('cocreation.rename.kpi.manualReview')}</span>
                <span className="cc-kpi-value cc-kpi-value--warning">
                  {preview.manualReview.length}
                </span>
              </div>
            </div>

            <section className="cc-surface-card">
              <h3 className="cc-section-title">
                <FluentIcon name="documentText" />
                {t('cocreation.rename.fileChangesTitle', { count: preview.fileChanges.length })}
              </h3>
              <div className="cc-scroll-box">
                <div className="cc-stack cc-stack--tight">
                  {preview.fileChanges.map((fc) => (
                    <div key={fc.filePath} className="cc-file-change-row">
                      <div className="cc-row cc-row--between cc-row--wrap">
                        <span className="cc-mono">{fc.filePath}</span>
                        <div className="cc-chip-list">
                          <Badge size="small" appearance="tint" color="subtle">
                            {localizeTargetKind(fc.targetKind, t)}
                          </Badge>
                          <Badge size="small" appearance="tint" color="brand">
                            {t('cocreation.rename.hitsCount', { count: fc.replacementCount })}
                          </Badge>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </div>
        ) : step === 3 && executed ? (
          <div className="cc-stack" data-testid="rename-committed-stage">
            <MessageBar intent="success" layout="multiline">
              <MessageBarBody>
                <MessageBarTitle>{t('cocreation.rename.committedTitle')}</MessageBarTitle>
                {t('cocreation.rename.committedSummary', {
                  oldName: executed.undoPatch.oldName,
                  newName: executed.undoPatch.newName,
                  files: executed.changedFiles,
                })}
              </MessageBarBody>
            </MessageBar>

            <section className="cc-surface-card cc-surface-card--opaque">
              <div className="cc-row cc-row--between cc-row--wrap">
                <div className="cc-stack cc-stack--tight">
                  <span className="cc-section-title">
                    <FluentIcon name="undo" />
                    {t('cocreation.rename.undoCardTitle')}
                  </span>
                  <span className="cc-mono cc-muted">
                    {t('cocreation.rename.patchIdLabel', { patchId: executed.undoPatch.patchId })}
                  </span>
                </div>
                {!readOnly && (
                  <Button
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="undo" />}
                    disabled={
                      busy || Boolean(undoResult?.ok && undoResult.skippedFiles.length === 0)
                    }
                    data-testid="rename-undo-btn"
                    onClick={() => void handleUndo()}
                  >
                    {t('cocreation.rename.undoAction')}
                  </Button>
                )}
              </div>

              {undoResult && (
                <>
                  <Divider />
                  <MessageBar
                    intent={undoResult.skippedFiles.length > 0 ? 'warning' : 'success'}
                    layout="multiline"
                    data-testid="rename-undo-result"
                  >
                    <MessageBarBody>
                      {t('cocreation.rename.undoResultSummary', {
                        restored: undoResult.restoredFiles.length,
                        skipped: undoResult.skippedFiles.length,
                      })}
                      {undoResult.skippedFiles.length > 0 && (
                        <ul className="cc-turn-undo-skip-list">
                          {undoResult.skippedFiles.map((s) => (
                            <li key={s.filePath}>{s.filePath}</li>
                          ))}
                        </ul>
                      )}
                    </MessageBarBody>
                  </MessageBar>
                </>
              )}
            </section>
          </div>
        ) : null}
      </div>
    </AppDialog>
  );
}

export default SafeEntityRenameModal;
