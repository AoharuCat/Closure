import { useEffect, useMemo, useState } from 'react';
import type {
  DeleteImpactRef,
  DeleteImpactReport,
  ExecuteChapterRollbackResult,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  DangerButton,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
} from '../../shared/components/fluent';
import {
  executeSafeDelete,
  previewDeleteImpact,
  rollbackLatestChapter,
} from '../../shared/api/safeDelete';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useToastStore } from '../../shared/store/toastStore';
import { syncWorkspaceAfterSafeDeleteMutation, useSafeDeleteStore } from './safeDeleteStore';
import {
  buildSafeDeleteTopSummary,
  formatRecommendedSoftAction,
  formatVisualBacklinkRefText,
} from './safeDeleteI18n';
import './safeDelete.css';
export { buildSafeDeleteTopSummary, formatVisualBacklinkRefText };
export type BlastBucketKey =
  'visual_assets' | 'scenes' | 'outlines' | 'promises' | 'atlas' | 'graph' | 'derived';
type VisualAssetDeletePolicy = 'keep_referenced_canon' | 'unbind_and_soft_delete_to_trash';
type VisualBacklinkRoleKey =
  | 'safeDelete.visualRoleCover'
  | 'safeDelete.visualRoleCharacter'
  | 'safeDelete.visualRoleScene'
  | 'safeDelete.visualRoleAtlas'
  | 'safeDelete.visualRoleCard'
  | 'safeDelete.visualRoleOther';
export function classifyBlastRef(ref: DeleteImpactRef): BlastBucketKey {
  const scopeLower = ref.scope.toLowerCase();
  const pathLower = ref.path.toLowerCase();
  const hay = `${ref.scope} ${ref.path} ${ref.summary}`.toLowerCase();
  if (
    scopeLower === 'visual_assets' ||
    scopeLower === 'visual_asset' ||
    pathLower.startsWith('closure_visual_asset_uses.') ||
    pathLower === 'meta.cover_image' ||
    pathLower.startsWith('atlas.assets.') ||
    hay.includes('visual_asset') ||
    hay.includes('cover_image') ||
    hay.includes('视觉资产') ||
    hay.includes('书籍封面') ||
    hay.includes('分卷封面') ||
    hay.includes('底图') ||
    hay.includes('概念图') ||
    hay.includes('定妆') ||
    hay.includes('立绘') ||
    hay.includes('场景插画')
  ) {
    return 'visual_assets';
  }
  if (hay.includes('atlas') || hay.includes('map') || hay.includes('spatial')) return 'atlas';
  if (hay.includes('relationship') || hay.includes('graph') || hay.includes('edge')) return 'graph';
  if (hay.includes('promise') || hay.includes('foreshadow')) return 'promises';
  if (hay.includes('scene') || hay.includes('line') || hay.includes('storyline')) return 'scenes';
  if (
    hay.includes('outline') ||
    hay.includes('episode') ||
    hay.includes('phase') ||
    hay.includes('unit')
  ) {
    return 'outlines';
  }
  return 'derived';
}

function classifyVisualBacklinkRole(ref: DeleteImpactRef): VisualBacklinkRoleKey {
  const hay = `${ref.scope} ${ref.path} ${ref.summary}`.toLowerCase();
  if (hay.includes('cover') || hay.includes('封面')) {
    return 'safeDelete.visualRoleCover';
  }
  if (
    hay.includes('character-') ||
    hay.includes('avatar') ||
    hay.includes('identity-sheet') ||
    hay.includes('portrait') ||
    hay.includes('角色') ||
    hay.includes('定妆') ||
    hay.includes('立绘')
  ) {
    return 'safeDelete.visualRoleCharacter';
  }
  if (
    hay.includes('atlas') ||
    hay.includes('map') ||
    hay.includes('底图') ||
    hay.includes('地标')
  ) {
    return 'safeDelete.visualRoleAtlas';
  }
  if (
    hay.includes('scene') ||
    hay.includes('chapter') ||
    hay.includes('storyboard') ||
    hay.includes('场景') ||
    hay.includes('章节') ||
    hay.includes('分镜')
  ) {
    return 'safeDelete.visualRoleScene';
  }
  if (hay.includes('card-visual') || hay.includes('设定卡')) {
    return 'safeDelete.visualRoleCard';
  }
  return 'safeDelete.visualRoleOther';
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) {
    const trimmed = err.message.trim();
    if (trimmed) return trimmed;
  } else if (typeof err === 'string') {
    const trimmed = err.trim();
    if (trimmed) return trimmed;
  } else if (err != null) {
    const str = String(err).trim();
    if (str && str !== '[object Object]') return str;
  }
  return fallback;
}

export function SafeDeleteModal() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const creativeFields = useAppStore((s) => s.creativeFields);
  const assetCards = useAppStore((s) => (s as { assetCards?: unknown }).assetCards);
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const currentProjectName = useAppStore((s) => s.currentProject?.name);
  const { t } = useI18n(resolvedLocale);
  const modalOpen = useSafeDeleteStore((s) => s.modalOpen);
  const request = useSafeDeleteStore((s) => s.modalRequest);
  const retained = useRetainedOpenValue(modalOpen ? request : null);
  const visibleRequest = retained.value;
  const dialogMotion = useDialogMotion(retained.open);
  const closeModal = useSafeDeleteStore((s) => s.closeModal);
  useModalStackRegistration('safe-delete-modal', retained.open, 'confirm', closeModal);
  const openTrashDrawer = useSafeDeleteStore((s) => s.openTrashDrawer);
  const bumpTrashRefresh = useSafeDeleteStore((s) => s.bumpTrashRefresh);
  const [loading, setLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [report, setReport] = useState<DeleteImpactReport | null>(null);
  const [rollbackPreview, setRollbackPreview] = useState<ExecuteChapterRollbackResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [intermediatePolicy, setIntermediatePolicy] = useState<
    'renumber_shift' | 'preserve_gap_freeze'
  >('preserve_gap_freeze');
  const [rollbackPolicy, setRollbackPolicy] = useState<
    'rollback_latest_keep_episode' | 'rollback_latest_with_episode'
  >('rollback_latest_keep_episode');
  const [visualAssetPolicy, setVisualAssetPolicy] =
    useState<VisualAssetDeletePolicy>('keep_referenced_canon');
  const [confirmUnlock, setConfirmUnlock] = useState(false);
  const [forceHardConflicts, setForceHardConflicts] = useState(false);
  const isRollbackMode = visibleRequest?.mode === 'chapter_rollback';
  const isVisualAssetTarget = !isRollbackMode && visibleRequest?.target?.kind === 'visual_asset';
  const isIntermediateChapterDelete = useMemo(() => {
    if (
      !visibleRequest ||
      visibleRequest.mode !== 'safe_delete' ||
      visibleRequest.target?.kind !== 'chapter'
    ) {
      return false;
    }
    if (visibleRequest.isIntermediateChapter !== undefined) {
      return visibleRequest.isIntermediateChapter;
    }
    if (novelChapters.length <= 1) return false;
    const maxOrder = Math.max(...novelChapters.map((c) => c.sortOrder ?? 0));
    const matched = novelChapters.find((c) => c.id === visibleRequest.target?.id);
    if (matched) return (matched.sortOrder ?? 0) < maxOrder;
    return (
      report?.recommendedChapterPolicy === 'intermediate_clear_keep_numbering' ||
      report?.recommendedChapterPolicy === 'intermediate_remove_shift_numbering'
    );
  }, [visibleRequest, novelChapters, report?.recommendedChapterPolicy]);
  useEffect(() => {
    if (!modalOpen || !request) return;
    setErrorText(null);
    setConfirmUnlock(false);
    setForceHardConflicts(false);
    setVisualAssetPolicy('keep_referenced_canon');

    if (
      request.initialChapterPolicy === 'renumber_shift' ||
      request.initialChapterPolicy === 'intermediate_remove_shift_numbering'
    ) {
      setIntermediatePolicy('renumber_shift');
    } else {
      setIntermediatePolicy('preserve_gap_freeze');
    }

    if (request.initialRollbackPolicy) {
      setRollbackPolicy(request.initialRollbackPolicy);
    } else {
      setRollbackPolicy('rollback_latest_keep_episode');
    }
  }, [modalOpen, request]);

  useEffect(() => {
    if (!modalOpen || !request) return;
    let cancelled = false;

    const loadPreview = async () => {
      setLoading(true);
      setErrorText(null);
      try {
        if (request.mode === 'chapter_rollback') {
          const dryRes = await rollbackLatestChapter({
            projectPath: request.projectPath,
            chapterId: request.chapterId,
            policy: rollbackPolicy,
            dryRun: true,
          });
          if (cancelled) return;
          setRollbackPreview(dryRes);
          if (!dryRes.ok) {
            setErrorText(dryRes.error ?? t('overviewSetup.safeDelete_unknownIpcError'));
            setReport(request.initialReport ?? null);
          } else if (dryRes.chapterId) {
            const impact = await previewDeleteImpact({
              projectPath: request.projectPath,
              target: { kind: 'chapter', id: dryRes.chapterId },
            });
            if (!cancelled) setReport(impact);
          }
        } else if (request.target) {
          if (request.initialReport && !confirmUnlock) {
            setReport(request.initialReport);
          } else {
            const impact = await previewDeleteImpact({
              projectPath: request.projectPath,
              target: request.target,
              confirmUnlockLocked: confirmUnlock,
              allowNonLatestChapterRemove: request.target.kind === 'chapter',
            });
            if (!cancelled) setReport(impact);
          }
        }
      } catch (err) {
        if (!cancelled) {
          const msg = extractErrorMessage(err, t('overviewSetup.safeDelete_unknownIpcError'));
          setErrorText(t('overviewSetup.safeDelete_operationFailedToast', { error: msg }));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadPreview();
    return () => {
      cancelled = true;
    };
  }, [modalOpen, request, rollbackPolicy, confirmUnlock, t]);

  const bucketedRefs = useMemo(() => {
    const groups: Record<BlastBucketKey, DeleteImpactRef[]> = {
      visual_assets: [],
      scenes: [],
      outlines: [],
      promises: [],
      atlas: [],
      graph: [],
      derived: [],
    };
    if (!report) return groups;
    const seenKeys = new Set<string>();
    const allRefs = [
      ...report.hardNarrativeConflicts,
      ...report.reassignableRefs,
      ...report.autoCleanableRefs,
    ];
    for (const ref of allRefs) {
      const dedupeKey = `${ref.scope}|${ref.path}|${ref.summary}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      groups[classifyBlastRef(ref)].push(ref);
    }
    if (report.atlasCascadePlan) {
      for (const rem of report.atlasCascadePlan.removedIds) {
        const refPath = `atlas.${rem.collection}.${rem.id}`;
        const synthetic: DeleteImpactRef = {
          scope: 'atlas',
          path: refPath,
          entityId: rem.id,
          summary: `${rem.collection}:${rem.id}`,
        };
        const dedupeKey = `${synthetic.scope}|${synthetic.path}|${synthetic.summary}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        const bucket = rem.collection === 'assets' ? 'visual_assets' : 'atlas';
        groups[bucket].push(synthetic);
      }
    }
    return groups;
  }, [report]);

  const visualAssetBacklinkCount = bucketedRefs.visual_assets.length;
  const hasVisualBacklinks = visualAssetBacklinkCount > 0;
  const hasHardConflicts = (report?.hardNarrativeConflicts.length ?? 0) > 0;

  useEffect(() => {
    if (!isVisualAssetTarget || !report) return;
    if (hasVisualBacklinks || hasHardConflicts) {
      setVisualAssetPolicy('keep_referenced_canon');
    } else {
      setVisualAssetPolicy('unbind_and_soft_delete_to_trash');
    }
  }, [isVisualAssetTarget, report, hasVisualBacklinks, hasHardConflicts]);

  const totalBlastCount = useMemo(() => {
    if (!report) return 0;
    return (
      bucketedRefs.visual_assets.length +
      bucketedRefs.scenes.length +
      bucketedRefs.outlines.length +
      bucketedRefs.promises.length +
      bucketedRefs.atlas.length +
      bucketedRefs.graph.length +
      bucketedRefs.derived.length
    );
  }, [report, bucketedRefs]);

  if (!retained.mounted || !visibleRequest) return null;

  const LOCK_PATTERN = /lock|锁定|解锁/i;
  const isLockedBlocked = Boolean(
    (report?.blockedReason && LOCK_PATTERN.test(report.blockedReason)) ||
      (report?.atlasCascadePlan?.blockedByLocks?.length ?? 0) > 0 ||
      report?.hardNarrativeConflicts.some((ref) => LOCK_PATTERN.test(ref.summary)),
  );
  const showUnlockCheckbox = isLockedBlocked || confirmUnlock;

  const hasReferencedVisualCanon = isVisualAssetTarget && (hasVisualBacklinks || hasHardConflicts);
  const isKeepingReferencedCanonImage =
    hasReferencedVisualCanon && visualAssetPolicy === 'keep_referenced_canon';

  const canConfirm =
    !loading &&
    !executing &&
    (isKeepingReferencedCanonImage ||
      ((!hasHardConflicts || forceHardConflicts) &&
        (!isLockedBlocked || confirmUnlock) &&
        (isRollbackMode ? Boolean(rollbackPreview?.ok) : true)));

  const disabledReasonText = (() => {
    if (loading || executing || canConfirm) return null;
    if (isRollbackMode && !rollbackPreview?.ok) {
      return t('overviewSetup.safeDelete_disabledHintRollbackUnavailable');
    }
    const needsUnlock = isLockedBlocked && !confirmUnlock;
    const needsConflictAck = hasHardConflicts && !forceHardConflicts;
    if (needsUnlock && needsConflictAck) {
      return t('overviewSetup.safeDelete_disabledHintUnlockAndConflict');
    }
    if (needsUnlock) {
      return t('overviewSetup.safeDelete_disabledHintUnlockRequired');
    }
    if (needsConflictAck) {
      return t(
        isRollbackMode
          ? 'overviewSetup.safeDelete_disabledHintRollbackConflictRequired'
          : 'overviewSetup.safeDelete_disabledHintConflictRequired',
      );
    }
    return null;
  })();

  const handleConfirm = async () => {
    if (!canConfirm || !request) return;
    if (isKeepingReferencedCanonImage) {
      closeModal();
      return;
    }
    setExecuting(true);
    setErrorText(null);
    try {
      if (isRollbackMode) {
        const res = await rollbackLatestChapter({
          projectPath: request.projectPath,
          chapterId: request.chapterId ?? rollbackPreview?.chapterId,
          policy: rollbackPolicy,
          operationId: request.operationId,
          dryRun: false,
        });
        if (!res.ok) {
          const msg = res.error ?? t('overviewSetup.safeDelete_unknownIpcError');
          const bannerText = t('overviewSetup.safeDelete_operationFailedToast', { error: msg });
          setErrorText(bannerText);
          useToastStore.getState().showToast(bannerText, 'error');
          return;
        }
        await syncWorkspaceAfterSafeDeleteMutation({
          projectPath: request.projectPath,
          closedRelativePaths: res.chapterId ? [`chapters/${res.chapterId}.md`] : [],
        });
        bumpTrashRefresh();
        useToastStore.getState().showToast(
          t('overviewSetup.safeDelete_rollbackSuccessToast', {
            chapterId: res.chapterId,
            opId: res.opId,
          }),
          'success',
        );
        request.onCompleted?.();
        closeModal();
        return;
      }

      if (!request.target) return;
      const res = await executeSafeDelete({
        projectPath: request.projectPath,
        target: request.target,
        operationId: request.operationId,
        ...(isIntermediateChapterDelete ? { chapterPolicy: intermediatePolicy } : {}),
        ...(confirmUnlock ? { confirmUnlockLocked: true } : {}),
        ...(forceHardConflicts ? { forceHardConflicts: true } : {}),
        dryRun: false,
      });
      if (!res.ok) {
        const msg =
          res.error ?? res.report?.blockedReason ?? t('overviewSetup.safeDelete_unknownIpcError');
        const bannerText = t('overviewSetup.safeDelete_operationFailedToast', { error: msg });
        setErrorText(bannerText);
        useToastStore.getState().showToast(bannerText, 'error');
        return;
      }
      await syncWorkspaceAfterSafeDeleteMutation({
        projectPath: request.projectPath,
        closedRelativePaths:
          request.target.kind === 'chapter' ? [`chapters/${request.target.id}.md`] : [],
      });
      bumpTrashRefresh();
      useToastStore
        .getState()
        .showToast(
          t('overviewSetup.safeDelete_safeDeleteSuccessToast', { opId: res.opId }),
          'success',
        );
      request.onCompleted?.();
      closeModal();
    } catch (err) {
      const msg = extractErrorMessage(err, t('overviewSetup.safeDelete_unknownIpcError'));
      const bannerText = t('overviewSetup.safeDelete_operationFailedToast', { error: msg });
      setErrorText(bannerText);
      useToastStore.getState().showToast(bannerText, 'error');
    } finally {
      setExecuting(false);
    }
  };

  const targetKindLabel = visibleRequest.target
    ? t(`overviewSetup.safeDelete_targetKind_${visibleRequest.target.kind}`)
    : t('overviewSetup.safeDelete_targetKind_chapter');

  const bucketLabels: ReadonlyArray<{ key: BlastBucketKey; labelKey: string }> = [
    { key: 'visual_assets', labelKey: 'safeDelete.blastGroupVisualAssets' },
    { key: 'scenes', labelKey: 'overviewSetup.safeDelete_blastGroupScenes' },
    { key: 'outlines', labelKey: 'overviewSetup.safeDelete_blastGroupOutlines' },
    { key: 'promises', labelKey: 'overviewSetup.safeDelete_blastGroupPromises' },
    { key: 'atlas', labelKey: 'overviewSetup.safeDelete_blastGroupAtlas' },
    { key: 'graph', labelKey: 'overviewSetup.safeDelete_blastGroupGraph' },
    { key: 'derived', labelKey: 'overviewSetup.safeDelete_blastGroupDerived' },
  ];

  const resolveVisualSubjectName = (targetKind: string, subjectId: string): string | null => {
    if (targetKind === 'project-cover' && currentProjectName) {
      return currentProjectName;
    }
    const cards = Array.isArray(assetCards)
      ? (assetCards as Array<{ id?: string; name?: string; title?: string }>)
      : Array.isArray(creativeFields.asset_cards)
        ? (creativeFields.asset_cards as Array<{ id?: string; name?: string; title?: string }>)
        : [];
    const cardHit = cards.find((c) => c.id === subjectId);
    if (cardHit?.name) return cardHit.name;
    if (cardHit?.title) return cardHit.title;

    const chapterHit = novelChapters.find((c) => c.id === subjectId);
    if (chapterHit?.title) return chapterHit.title;

    const mapHit = atlasSnapshot?.maps.find((m) => m.mapId === subjectId);
    if (mapHit?.title) return mapHit.title;

    const locHit = atlasSnapshot?.locationBindings.find((l) => l.objectId === subjectId);
    if (locHit?.title) return locHit.title;

    return null;
  };

  const topSummaryText = report
    ? buildSafeDeleteTopSummary(
        report,
        visualAssetBacklinkCount,
        totalBlastCount,
        isVisualAssetTarget,
        t,
      )
    : null;

  const rawBlockedWarningTitle = t('overviewSetup.safeDelete_blockedWarningTitle').trim();
  const blockedWarningTitle = /[:：]$/.test(rawBlockedWarningTitle)
    ? rawBlockedWarningTitle
    : t('safeDelete.blockedWarningWithColon', { title: rawBlockedWarningTitle });

  return (
    <Dialog
      open={retained.open}
      {...dialogMotion.dialog}
      onOpenChange={(_, data) => {
        if (!data.open && !executing) closeModal();
      }}
    >
      <DialogSurface
        {...dialogMotion.surface}
        className="safe-delete-dialog"
        data-testid="safe-delete-modal"
      >
        <DialogBody>
          <DialogTitle>
            {isRollbackMode
              ? t('overviewSetup.safeDelete_modalTitleRollback')
              : t('overviewSetup.safeDelete_modalTitleSafeDelete')}
          </DialogTitle>

          <DialogContent className="safe-delete-content">
            {/* Safety Net Banner */}
            <div className="safe-delete-safety-bar" data-testid="safe-delete-safety-net">
              <div className="safe-delete-safety-bar__head">
                <FluentIcon name="shield" />
                <span>{t('overviewSetup.safeDelete_safetyGuaranteeBadge')}</span>
              </div>
              <p className="safe-delete-safety-bar__desc">
                {t('overviewSetup.safeDelete_safetyGuaranteeDesc')}
              </p>
            </div>

            {/* Target Summary */}
            <div className="safe-delete-target-bar">
              <Badge appearance="tint" color="informative">
                {targetKindLabel}
              </Badge>
              <strong>
                {isRollbackMode
                  ? rollbackPreview?.chapterId || visibleRequest.chapterId || '—'
                  : visibleRequest.target?.label || visibleRequest.target?.id || '—'}
              </strong>
              {visibleRequest.target?.label &&
                visibleRequest.target.label !== visibleRequest.target.id && (
                  <Badge appearance="outline">{visibleRequest.target.id}</Badge>
                )}
              {topSummaryText && (
                <p
                  className="safe-delete-target-bar__summary"
                  data-testid="safe-delete-top-summary"
                >
                  {topSummaryText}
                </p>
              )}
              {visibleRequest.reason && (
                <p className="safe-delete-target-bar__summary">
                  <strong>{t('overviewSetup.safeDelete_proposalReasonLabel')}</strong>
                  {visibleRequest.reason}
                </p>
              )}
            </div>

            {loading && (
              <div role="status" className="safe-delete-loading">
                <Spinner size="tiny" />
                <span>{t('overviewSetup.safeDelete_loadingImpact')}</span>
              </div>
            )}

            {errorText && (
              <MessageBar
                intent="error"
                layout="multiline"
                role="alert"
                data-testid="safe-delete-error-banner"
              >
                <MessageBarBody>{errorText}</MessageBarBody>
              </MessageBar>
            )}

            {/* Recommended Soft Action */}
            {report?.recommendedSoftAction && (
              <MessageBar
                intent="info"
                layout="multiline"
                data-testid="safe-delete-soft-recommendation"
              >
                <MessageBarBody>
                  <MessageBarTitle>{t('overviewSetup.safeDelete_softActionTitle')}</MessageBarTitle>
                  {formatRecommendedSoftAction(report.recommendedSoftAction, t)}
                </MessageBarBody>
              </MessageBar>
            )}

            {/* Lock / Block Warning */}
            {report?.blockedReason && (
              <MessageBar
                intent="warning"
                layout="multiline"
                data-testid="safe-delete-blocked-warning"
              >
                <MessageBarBody>
                  <MessageBarTitle>{blockedWarningTitle}</MessageBarTitle>
                  {report.blockedReason}
                </MessageBarBody>
              </MessageBar>
            )}

            {/* Wave 9B 7th Bucket Visual Asset 2-Policy Selector */}
            {isVisualAssetTarget &&
              report &&
              (hasReferencedVisualCanon ? (
                <div
                  className="safe-delete-policy-section"
                  data-testid="visual-asset-delete-policy-group"
                >
                  <span className="safe-delete-section-label">
                    <FluentIcon name="image" />
                    <span>{t('safeDelete.visualPolicyTitle')}</span>
                  </span>
                  <SegmentedControl
                    variant="unstyled"
                    className="safe-delete-policy-grid"
                    optionClassName="safe-delete-policy-card"
                    activeOptionClassName="is-selected"
                    aria-label={t('safeDelete.visualPolicyTitle')}
                    value={visualAssetPolicy}
                    onChange={setVisualAssetPolicy}
                    options={[
                      {
                        value: 'keep_referenced_canon',
                        testId: 'policy-visual-keep-canon',
                        label: (
                          <>
                            <span className="safe-delete-policy-card__title">
                              {t('safeDelete.visualPolicyKeepTitle')}
                            </span>
                            <span className="safe-delete-policy-card__desc">
                              {t('safeDelete.visualPolicyKeepDesc')}
                            </span>
                          </>
                        ),
                      },
                      {
                        value: 'unbind_and_soft_delete_to_trash',
                        testId: 'policy-visual-unbind-soft-delete',
                        label: (
                          <>
                            <span className="safe-delete-policy-card__title">
                              {t('safeDelete.visualPolicyUnbindSoftDeleteTitle')}
                            </span>
                            <span className="safe-delete-policy-card__desc">
                              {t('safeDelete.visualPolicyUnbindSoftDeleteDesc')}
                            </span>
                          </>
                        ),
                      },
                    ]}
                  />
                </div>
              ) : (
                <MessageBar
                  intent="info"
                  layout="multiline"
                  data-testid="visual-asset-unused-notice"
                >
                  <MessageBarBody>{t('safeDelete.visualPolicyUnusedNotice')}</MessageBarBody>
                </MessageBar>
              ))}

            {/* Intermediate Chapter 2-Policy Selector */}
            {!isRollbackMode && isIntermediateChapterDelete && (
              <div
                className="safe-delete-policy-section"
                data-testid="intermediate-chapter-policy-group"
              >
                <span className="safe-delete-section-label">
                  {t('overviewSetup.safeDelete_intermediatePolicyTitle')}
                </span>
                <SegmentedControl
                  variant="unstyled"
                  className="safe-delete-policy-grid"
                  optionClassName="safe-delete-policy-card"
                  activeOptionClassName="is-selected"
                  aria-label={t('overviewSetup.safeDelete_intermediatePolicyTitle')}
                  value={intermediatePolicy}
                  onChange={setIntermediatePolicy}
                  options={[
                    {
                      value: 'preserve_gap_freeze',
                      testId: 'policy-preserve-gap-freeze',
                      label: (
                        <>
                          <span className="safe-delete-policy-card__title">
                            {t('overviewSetup.safeDelete_policyPreserveGapTitle')}
                          </span>
                          <span className="safe-delete-policy-card__desc">
                            {t('overviewSetup.safeDelete_policyPreserveGapDesc')}
                          </span>
                        </>
                      ),
                    },
                    {
                      value: 'renumber_shift',
                      testId: 'policy-renumber-shift',
                      label: (
                        <>
                          <span className="safe-delete-policy-card__title">
                            {t('overviewSetup.safeDelete_policyRenumberShiftTitle')}
                          </span>
                          <span className="safe-delete-policy-card__desc">
                            {t('overviewSetup.safeDelete_policyRenumberShiftDesc')}
                          </span>
                        </>
                      ),
                    },
                  ]}
                />
              </div>
            )}

            {/* Latest Chapter Rollback 2-Policy Selector & Exact SQLite Preview */}
            {isRollbackMode && (
              <>
                <div
                  className="safe-delete-policy-section"
                  data-testid="latest-rollback-policy-group"
                >
                  <span className="safe-delete-section-label">
                    {t('overviewSetup.safeDelete_rollbackPolicyTitle')}
                  </span>
                  <SegmentedControl
                    variant="unstyled"
                    className="safe-delete-policy-grid"
                    optionClassName="safe-delete-policy-card"
                    activeOptionClassName="is-selected"
                    aria-label={t('overviewSetup.safeDelete_rollbackPolicyTitle')}
                    value={rollbackPolicy}
                    onChange={setRollbackPolicy}
                    options={[
                      {
                        value: 'rollback_latest_keep_episode',
                        testId: 'policy-rollback-keep-episode',
                        label: (
                          <>
                            <span className="safe-delete-policy-card__title">
                              {t('overviewSetup.safeDelete_rollbackKeepEpisodeTitle')}
                            </span>
                            <span className="safe-delete-policy-card__desc">
                              {t('overviewSetup.safeDelete_rollbackKeepEpisodeDesc')}
                            </span>
                          </>
                        ),
                      },
                      {
                        value: 'rollback_latest_with_episode',
                        testId: 'policy-rollback-with-episode',
                        label: (
                          <>
                            <span className="safe-delete-policy-card__title">
                              {t('overviewSetup.safeDelete_rollbackWithEpisodeTitle')}
                            </span>
                            <span className="safe-delete-policy-card__desc">
                              {t('overviewSetup.safeDelete_rollbackWithEpisodeDesc')}
                            </span>
                          </>
                        ),
                      },
                    ]}
                  />
                </div>

                {rollbackPreview?.ok && (
                  <div
                    className="safe-delete-rollback-preview"
                    data-testid="rollback-sqlite-preview"
                  >
                    <span className="safe-delete-section-label">
                      {t('overviewSetup.safeDelete_rollbackPreviewTitle')}
                    </span>
                    <ul>
                      <li>
                        {t('overviewSetup.safeDelete_rollbackTargetChapter', {
                          chapterId: rollbackPreview.chapterId,
                        })}
                        {' · '}
                        {rollbackPreview.episodeIds.length > 0
                          ? t('overviewSetup.safeDelete_rollbackLinkedEpisodes', {
                              episodes: rollbackPreview.episodeIds.join(', '),
                            })
                          : t('overviewSetup.safeDelete_rollbackNoLinkedEpisodes')}
                      </li>
                      <li>
                        {t('overviewSetup.safeDelete_rollbackCleanMdAndSummary', {
                          count:
                            rollbackPreview.sqliteSummary.removedChunkAndSummaryEntries +
                            rollbackPreview.sqliteSummary.removedChapterSummaries,
                        })}
                      </li>
                      <li>
                        {t('overviewSetup.safeDelete_rollbackCleanWorldState', {
                          patches: rollbackPreview.sqliteSummary.removedWorldPatches,
                          slices: rollbackPreview.sqliteSummary.removedWorldSlices,
                          gens: rollbackPreview.sqliteSummary.removedWorldGenerations,
                        })}
                      </li>
                      <li>
                        {t('overviewSetup.safeDelete_rollbackCleanCustomAndMentions', {
                          deltas: rollbackPreview.sqliteSummary.rolledBackCustomDeltas,
                          mentions: rollbackPreview.sqliteSummary.removedMentions,
                          feedback: rollbackPreview.sqliteSummary.removedFeedbackRows,
                        })}
                      </li>
                      <li>
                        {t('overviewSetup.safeDelete_rollbackCleanYamlRefs', {
                          removed: rollbackPreview.removedRefs.length,
                          updated: rollbackPreview.updatedRefs.length,
                        })}
                      </li>
                    </ul>
                  </div>
                )}
              </>
            )}

            {/* Blast Radius Structured View (7 Buckets Including visual_assets) */}
            {report && (
              <div className="safe-delete-blast-box" data-testid="safe-delete-blast-radius">
                <div className="safe-delete-section-label">
                  <span>{t('overviewSetup.safeDelete_blastRadiusTitle')}</span>
                </div>
                <div className="safe-delete-blast-badges">
                  <Badge appearance="tint" color="informative">
                    {t('overviewSetup.safeDelete_blastAutoCleanBadge', {
                      count: report.autoCleanableRefs.length,
                    })}
                  </Badge>
                  {report.reassignableRefs.length > 0 && (
                    <Badge appearance="tint" color="warning">
                      {t('overviewSetup.safeDelete_blastReassignBadge', {
                        count: report.reassignableRefs.length,
                      })}
                    </Badge>
                  )}
                  {report.hardNarrativeConflicts.length > 0 && (
                    <Badge appearance="tint" color="danger">
                      {t('overviewSetup.safeDelete_blastHardConflictBadge', {
                        count: report.hardNarrativeConflicts.length,
                      })}
                    </Badge>
                  )}
                  {hasVisualBacklinks && (
                    <Badge
                      appearance="tint"
                      color="important"
                      data-testid="safe-delete-visual-assets-badge"
                    >
                      {t('safeDelete.visualAssetsCountBadge', {
                        count: visualAssetBacklinkCount,
                      })}
                    </Badge>
                  )}
                </div>

                {totalBlastCount === 0 ? (
                  <p className="safe-delete-blast-empty">
                    {t('overviewSetup.safeDelete_blastEmptyClean')}
                  </p>
                ) : (
                  <div className="safe-delete-blast-groups">
                    {bucketLabels
                      .filter(({ key }) => bucketedRefs[key].length > 0)
                      .map(({ key, labelKey }) => {
                        const isVisualBucket = key === 'visual_assets';
                        return (
                          <div
                            key={key}
                            className={`safe-delete-blast-group${isVisualBucket ? ' safe-delete-blast-group--visual' : ''}`}
                            data-blast-group={key}
                            data-testid={
                              isVisualBucket ? 'safe-delete-bucket-visual-assets' : undefined
                            }
                          >
                            <div className="safe-delete-blast-group__head">
                              <span className="safe-delete-blast-group__title">
                                {isVisualBucket && <FluentIcon name="image" />}
                                <span>{t(labelKey)}</span>
                              </span>
                              <Badge appearance="outline" size="small">
                                {bucketedRefs[key].length}
                              </Badge>
                            </div>
                            {isVisualBucket && (
                              <p className="safe-delete-visual-note">
                                {t('safeDelete.visualBacklinkUnbindNote')}
                              </p>
                            )}
                            <ul className="safe-delete-blast-list">
                              {bucketedRefs[key].map((item, idx) => (
                                <li
                                  key={`${item.path}-${idx}`}
                                  className={
                                    isVisualBucket ? 'safe-delete-visual-ref-item' : undefined
                                  }
                                >
                                  {isVisualBucket && (
                                    <Badge appearance="tint" color="warning" size="small">
                                      {t(classifyVisualBacklinkRole(item))}
                                    </Badge>
                                  )}
                                  <span>
                                    {isVisualBucket
                                      ? formatVisualBacklinkRefText(
                                          item,
                                          resolveVisualSubjectName,
                                          t,
                                        )
                                      : `${item.summary}${item.detail ? ` (${item.detail})` : ''}`}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            )}
          </DialogContent>

          <DialogActions fluid className="safe-delete-actions">
            {!isKeepingReferencedCanonImage &&
              (showUnlockCheckbox || hasHardConflicts || disabledReasonText) && (
                <div className="safe-delete-confirm-gates" data-testid="safe-delete-confirm-gates">
                  {showUnlockCheckbox && (
                    <Checkbox
                      checked={confirmUnlock}
                      data-testid="safe-delete-unlock-checkbox"
                      label={t('overviewSetup.safeDelete_unlockConfirmCheckbox')}
                      onChange={(_, data) => setConfirmUnlock(Boolean(data.checked))}
                    />
                  )}
                  {hasHardConflicts && (
                    <Checkbox
                      checked={forceHardConflicts}
                      data-testid="safe-delete-force-conflicts-checkbox"
                      label={t(
                        isRollbackMode
                          ? 'overviewSetup.safeDelete_rollbackHardConflictCheckbox'
                          : 'overviewSetup.safeDelete_hardConflictCheckbox',
                      )}
                      onChange={(_, data) => setForceHardConflicts(Boolean(data.checked))}
                    />
                  )}
                  {disabledReasonText && (
                    <p
                      className="safe-delete-disabled-hint"
                      role="status"
                      data-testid="safe-delete-disabled-hint"
                    >
                      <FluentIcon name="warning" />
                      <span>{disabledReasonText}</span>
                    </p>
                  )}
                </div>
              )}

            <div className="safe-delete-actions-row">
              <Button
                appearance="subtle"
                size="small"
                className="safe-delete-actions__leading"
                icon={<FluentIcon name="history" />}
                data-testid="safe-delete-open-trash-btn"
                onClick={() => {
                  const projectPath = visibleRequest.projectPath;
                  closeModal();
                  openTrashDrawer({ projectPath });
                }}
              >
                {t('overviewSetup.safeDelete_openTrashSimpleBtn')}
              </Button>
              <Button appearance="secondary" disabled={executing} onClick={closeModal}>
                {t('overviewSetup.safeDelete_cancelBtn')}
              </Button>
              {isKeepingReferencedCanonImage ? (
                <Button
                  appearance="primary"
                  disabled={!canConfirm}
                  data-testid="safe-delete-keep-canon-btn"
                  icon={<FluentIcon name="shield" />}
                  onClick={() => {
                    void handleConfirm();
                  }}
                >
                  {t('safeDelete.visualConfirmKeepBtn')}
                </Button>
              ) : (
                <DangerButton
                  disabled={!canConfirm}
                  data-testid="safe-delete-confirm-btn"
                  icon={<FluentIcon name={isRollbackMode ? 'undo' : 'delete'} />}
                  onClick={() => {
                    void handleConfirm();
                  }}
                >
                  {executing
                    ? t(
                        isRollbackMode
                          ? 'overviewSetup.safeDelete_confirmRollbackBusy'
                          : 'overviewSetup.safeDelete_confirmSafeDeleteBusy',
                      )
                    : isVisualAssetTarget
                      ? t('safeDelete.visualConfirmUnbindDeleteBtn')
                      : t(
                          isRollbackMode
                            ? 'overviewSetup.safeDelete_confirmRollbackBtn'
                            : 'overviewSetup.safeDelete_confirmSafeDeleteBtn',
                        )}
                </DangerButton>
              )}
            </div>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
