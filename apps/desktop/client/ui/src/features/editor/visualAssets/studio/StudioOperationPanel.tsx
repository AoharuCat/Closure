import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { ModelConfig, ModelRef } from '@closure/shared-contracts';
import type {
  ImageStudioView,
  StudioContextInput,
  MediaUseTarget,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import { imageOperationStartSchema } from '@closure/shared-contracts/contracts/image-operation';
import { useRetainedOpenValue } from '../../../../shared/hooks/useDialogExitLifecycle';
import type { ImageOperationStart } from '@closure/shared-contracts/contracts/image-operation';
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
  makeStyles,
  shorthands,
  tokens,
} from '../../../../shared/components/fluent';
import { PanelBody, PanelEmpty, PanelShell } from '../../../../shared/components/panel';
import { useDialogMotion } from '../../../../shared/components/settings/useDialogMotion';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { useAtlasEcosystemStore } from '../../../../shared/store/atlasEcosystemStore';
import { useToastStore } from '../../../../shared/store/toastStore';
import { useModalStackRegistration } from '../../../../shared/store/modalStackStore';
import { sameProjectPath } from '../../../../shared/store/projectRunBusy';
import { adoptAssetAsBaseImage } from '../../../../shared/api/atlasEcosystem';
import { listAssets, updateAsset } from '../../../../shared/api/assets';
import { visualStudioApi, type HybridCompileResult } from '../../../../shared/api/visualStudioApi';
import { studioMediaUrl } from './studioMediaUrl';
import { SafeVisualImage } from './SafeVisualImage';
import { useStudioOperations, type StudioPendingSubmission } from './useStudioOperations';
import { StudioOperationPlan } from './StudioOperationPlan';
import {
  StudioManagedReferences,
  StudioManagedRefine,
  type ManagedReferenceEdit,
} from './StudioManagedInputs';
import type { ComposerOperationHandoff } from './ComposerStudioWorkspace';
import type { LoadIntoComposerTabPayload } from './visualStudioDraftStore';
import {
  DEFAULT_VISUAL_NEGATIVE_PROMPT,
  estimateVisualBatchAnlas,
  snapVisualDimensionToMultipleOf64,
} from './visualStudioWave6Helpers';
import { getDesktopNamespace, hasDesktopMethod } from '../../../../shared/api/callDesktop';
import { AlertBanner, InlineNotice } from '../../../../shared/components/feedback';
export interface AtlasImageStudioLaunchBrief {
  requestId: number;
  locationCardId?: string;
  objectId?: string;
  objectTitle?: string;
  storyStateSummary?: string;
  asOfStoryTime?: string | number;
  intent: 'generate-landmark' | 'select-base-image';
  sourceMapId?: string;
  prefillPrompt: string;
}

export interface VisualDeriveVariantRequest {
  readonly requestId: number;
  readonly assetId: string;
  readonly kind: 'inpaint' | 'lighting_variant' | 'outpaint';
  readonly relativePath?: string;
  readonly width?: number;
  readonly height?: number;
}

type Props = {
  projectPath: string;
  studio: ImageStudioView;
  config: ModelConfig;
  blocked: boolean;
  saveDraft: () => Promise<ImageStudioView>;
  publish: (result: StudioWireResult) => void;
  setBusy: (busy: boolean) => void;
  pendingSubmission: StudioPendingSubmission | null;
  setPendingSubmission: Dispatch<SetStateAction<StudioPendingSubmission | null>>;
  openContext: (context: StudioContextInput) => Promise<void>;
  saveReference: (edit: ManagedReferenceEdit) => Promise<void>;
  openManual: () => void;
  manageConnection: () => void;
  atlasBrief?: AtlasImageStudioLaunchBrief | null;
  compiledResult?: HybridCompileResult | null;
  composerHandoff?: ComposerOperationHandoff | null;
  stopAnlas?: number;
  exportedMaskBase64?: string | null;
  onClearExportedMask?: () => void;
  deriveRequest?: VisualDeriveVariantRequest | null;
  onClearDeriveRequest?: () => void;
  onNavigateToBatchQueue?: () => void;
  onLoadIntoComposerTab?: (payload: LoadIntoComposerTabPayload) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
};
export const useStudioOperationStyles = makeStyles({
  root: { flexShrink: 0, minWidth: 0 },
  body: { '&&': { overflow: 'visible', padding: tokens.spacingHorizontalL } },
  stack: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  row: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'end',
    gap: tokens.spacingHorizontalM,
    minWidth: 0,
  },
  field: { flexGrow: 1, flexBasis: '180px', minWidth: 0 },
  control: { '&&': { width: '100%', minWidth: 0, maxWidth: '100%' } },
  muted: { color: tokens.colorNeutralForeground2, margin: 0, overflowWrap: 'anywhere' },
  gallery: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))',
    gap: tokens.spacingHorizontalM,
  },
  candidate: {
    margin: 0,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalS,
    padding: tokens.spacingHorizontalM,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground2,
    ...shorthands.border('1px', 'solid', tokens.colorNeutralStroke2),
  },
  candidateHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: tokens.spacingHorizontalXS,
    minWidth: 0,
  },
  candidateTitle: {
    fontWeight: tokens.fontWeightSemibold,
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  candidateActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
  },
  preview: {
    width: '100%',
    height: '200px',
    objectFit: 'contain',
    borderRadius: tokens.borderRadiusSmall,
    backgroundColor: tokens.colorNeutralBackground1,
  },
  observation: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    margin: 0,
    fontSize: tokens.fontSizeBase200,
  },
  manual: {
    display: 'flex',
    flexDirection: 'column',
    flex: '1 0 360px',
    minHeight: 0,
    minWidth: 0,
    '&[hidden]': { display: 'none' },
  },
});
function sameUsage(a: MediaUseTarget, b: MediaUseTarget) {
  return a.kind === b.kind && a.subjectId === b.subjectId && a.slot === b.slot;
}

const ATLAS_LANDMARK_REF_RE = /\[atlas-landmark:([^|\]]+)\|([^\]]*)\]/;
function normalizeAssetRelativePath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/{2,}/g, '/')
    .toLowerCase();
}

function upsertAtlasLandmarkRef(
  existingSummary: string | undefined,
  targetId: string,
  label: string,
): string {
  const token = `[atlas-landmark:${targetId}|${label}]`;
  const trimmed = (existingSummary ?? '').trim();
  if (!trimmed) return token;
  if (ATLAS_LANDMARK_REF_RE.test(trimmed)) {
    return trimmed.replace(ATLAS_LANDMARK_REF_RE, token);
  }
  return `${trimmed}\n${token}`;
}

interface LandmarkTargetOption {
  key: string;
  id: string;
  label: string;
  usageTarget?: MediaUseTarget;
}

interface MapTargetOption {
  mapId: string;
  title: string;
}

function defaultDerivePromptForKind(kind: VisualDeriveVariantRequest['kind']): string {
  switch (kind) {
    case 'inpaint':
      return 'masterpiece, best quality, seamless local inpaint refinement, preserve subject identity and lighting consistency';
    case 'lighting_variant':
      return 'masterpiece, best quality, cinematic lighting variation, dramatic atmosphere shift, preserve composition and architecture';
    case 'outpaint':
      return 'masterpiece, best quality, seamless canvas outpainting, expand background environment naturally, consistent perspective';
  }
}

/** Author controls project real Main operation/media views; unsupported planning controls are not mounted. */
export function StudioOperationPanel(props: Props) {
  const styles = useStudioOperationStyles();
  const { t, studio } = props;
  const operations = useStudioOperations({
    projectPath: props.projectPath,
    studio,
    saveDraft: props.saveDraft,
    publish: props.publish,
    setBusy: props.setBusy,
    pendingSubmission: props.pendingSubmission,
    setPendingSubmission: props.setPendingSubmission,
  });
  const projectId = useAppStore((s) => s.currentProject?.projectId) ?? 'project-default';
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const atlasSnapshotProjectPath = useAtlasEcosystemStore((s) => s.atlasSnapshotProjectPath);
  const refreshAtlasSnapshot = useAtlasEcosystemStore((s) => s.refreshAtlasSnapshot);
  const refreshVisualOperationQueue = useVisualStudioStore((s) => s.refreshVisualOperationQueue);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const assetCards = useAppStore((s) => s.creativeFields?.asset_cards);
  const visualAssets = useVisualStudioStore((s) => s.visualAssets);
  const showToast = useToastStore((s) => s.showToast);
  const [sourceId, setSourceId] = useState(studio.context?.sourceId ?? '');
  const [historyId, setHistoryId] = useState('');
  const [usageId, setUsageId] = useState('');
  const [model, setModel] = useState<ModelRef | null>(null);
  const [versionId, setVersionId] = useState('');
  const [samples, setSamples] = useState(1);
  const [method, setMethod] = useState<'saved' | 'intent'>('saved');
  const [intent, setIntent] = useState('');
  const [directionCount, setDirectionCount] = useState('1');
  const [limit, setLimit] = useState<string | null>(null);
  const [purpose, setPurpose] = useState<ImageOperationStart['purpose']>('cover');
  const [reviewInstruction, setReviewInstruction] = useState(
    t('imageStudio.operation.reviewDefault'),
  );
  const [pipelineHandoffBusy, setPipelineHandoffBusy] = useState(false);
  const [pipelineHandoffNotice, setPipelineHandoffNotice] = useState<{
    intent: 'success' | 'error';
    message: string;
  } | null>(null);
  const [clearingUnknown, setClearingUnknown] = useState(false);
  const handleClearUnknown = async () => {
    const connId = operations.operation?.target.connectionId;
    const clearFn =
      typeof window !== 'undefined' ? getDesktopNamespace('imageStudio')?.clearUnknown : undefined;
    if (!connId || typeof clearFn !== 'function') return;
    setClearingUnknown(true);
    try {
      const res = await clearFn({
        projectDir: props.projectPath,
        connectionId: connId,
        reason: 'author-reconciled',
      });
      if (!res?.ok) {
        showToast(res?.error || t('imageStudio.unknown'), 'error');
        return;
      }
      await operations.refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setClearingUnknown(false);
    }
  };
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const appliedAtlasBriefRef = useRef<number | null>(null);
  const appliedComposerHandoffRef = useRef<number | null>(null);
  const appliedDeriveRequestRef = useRef<number | null>(null);
  const [atlasActionBusy, setAtlasActionBusy] = useState(false);
  const [baseMapDialog, setBaseMapDialog] = useState<{
    relativePath: string;
    selectedMapId: string;
  } | null>(null);
  const [landmarkDialog, setLandmarkDialog] = useState<{
    assetId: string;
    relativePath: string;
    selectedKey: string;
  } | null>(null);
  const baseMapRetained = useRetainedOpenValue(baseMapDialog);
  const landmarkRetained = useRetainedOpenValue(landmarkDialog);
  const baseMapDialogMotion = useDialogMotion(baseMapRetained.open);
  const landmarkDialogMotion = useDialogMotion(landmarkRetained.open);

  const dismissBaseMapDialog = useCallback(() => {
    if (!atlasActionBusy) setBaseMapDialog(null);
  }, [atlasActionBusy]);

  const dismissLandmarkDialog = useCallback(() => {
    if (!atlasActionBusy) setLandmarkDialog(null);
  }, [atlasActionBusy]);

  useModalStackRegistration(
    'studio-ops-base-map-dialog',
    baseMapDialog !== null,
    'dialog',
    dismissBaseMapDialog,
  );
  useModalStackRegistration(
    'studio-ops-landmark-dialog',
    landmarkDialog !== null,
    'dialog',
    dismissLandmarkDialog,
  );

  useEffect(() => {
    if (!props.projectPath || typeof refreshAtlasSnapshot !== 'function') return;
    if (atlasSnapshot && sameProjectPath(atlasSnapshotProjectPath, props.projectPath)) return;
    void refreshAtlasSnapshot(props.projectPath).catch(() => {});
  }, [props.projectPath, atlasSnapshot, atlasSnapshotProjectPath, refreshAtlasSnapshot]);

  // Prefill generation draft from Atlas handoff (zero automatic spend/generation).
  useEffect(() => {
    const brief = props.atlasBrief;
    if (!brief || appliedAtlasBriefRef.current === brief.requestId) return;
    appliedAtlasBriefRef.current = brief.requestId;
    setMethod('intent');
    setPurpose('location');
    setIntent(brief.prefillPrompt);
    const matchingSource = studio.sourceEntries?.find(
      (entry) =>
        (brief.locationCardId && entry.context.sourceId === `asset-card:${brief.locationCardId}`) ||
        (brief.objectId && entry.context.sourceId === `atlas-object:${brief.objectId}`),
    );
    if (matchingSource) {
      setSourceId(matchingSource.context.sourceId);
    }
  }, [props.atlasBrief, studio.sourceEntries]);

  // Prefill intent from ComposerStudioWorkspace handoff without overriding saved-work mode.
  useEffect(() => {
    const handoff = props.composerHandoff;
    if (!handoff || appliedComposerHandoffRef.current === handoff.requestId) return;
    appliedComposerHandoffRef.current = handoff.requestId;
    setIntent(handoff.compiledPrompt);
    setPipelineHandoffNotice(null);
  }, [props.composerHandoff]);

  // Apply variant derivation handoff (`inpaint` / `lighting_variant` / `outpaint`).
  useEffect(() => {
    const derive = props.deriveRequest;
    if (!derive || appliedDeriveRequestRef.current === derive.requestId) return;
    appliedDeriveRequestRef.current = derive.requestId;
    setMethod('intent');
    setPurpose(derive.kind === 'lighting_variant' ? 'scene' : 'reference-edit');
    setIntent(defaultDerivePromptForKind(derive.kind));
    setPipelineHandoffNotice(null);
  }, [props.deriveRequest]);

  const effectiveCompiledPrompt =
    props.composerHandoff?.compiledPrompt ||
    props.compiledResult?.novelAi.baseCaption ||
    (props.deriveRequest ? defaultDerivePromptForKind(props.deriveRequest.kind) : '');
  const effectiveNegativePrompt =
    props.composerHandoff?.negativePrompt ||
    props.compiledResult?.novelAi.negativeCaption ||
    DEFAULT_VISUAL_NEGATIVE_PROMPT;
  const effectiveStopAnlas = props.stopAnlas ?? props.composerHandoff?.stopAnlas ?? 200;

  const handleProposePipelineFromHandoff = async () => {
    const promptToSend = (intent.trim() || effectiveCompiledPrompt).trim();
    if (!promptToSend) return;
    setPipelineHandoffBusy(true);
    setPipelineHandoffNotice(null);
    try {
      const derive = props.deriveRequest;
      const opKind = derive
        ? derive.kind === 'inpaint'
          ? 'inpaint'
          : derive.kind === 'outpaint'
            ? 'outpaint'
            : 'img2img'
        : props.exportedMaskBase64
          ? 'inpaint'
          : 'generate';
      const rawWidth =
        derive?.width ?? props.composerHandoff?.width ?? props.compiledResult?.novelAi.width ?? 832;
      const rawHeight =
        derive?.height ??
        props.composerHandoff?.height ??
        props.compiledResult?.novelAi.height ??
        1216;
      const width = snapVisualDimensionToMultipleOf64(rawWidth, 832);
      const height = snapVisualDimensionToMultipleOf64(rawHeight, 1216);
      const steps = props.composerHandoff?.steps ?? props.compiledResult?.novelAi.steps ?? 28;
      const engine =
        props.composerHandoff?.engine ?? props.compiledResult?.engine ?? 'novelai_v5_full';
      const cost = estimateVisualBatchAnlas({
        engine,
        width,
        height,
        steps,
        sampleCount: samples,
      });

      const res = await visualStudioApi.operationPropose({
        projectId,
        operationKind: opKind,
        engine,
        sourceOrigin: 'author_ui',
        title: derive
          ? `${t(`imageStudio.workbench.detail.${derive.kind === 'inpaint' ? 'deriveInpaint' : derive.kind === 'lighting_variant' ? 'deriveLighting' : 'deriveOutpaint'}`)} · ${derive.assetId}`
          : t('imageStudio.workbench.compose.directProposalTitle'),
        targetSubjectKind: 'project',
        targetSubjectId: projectId,
        targetSlot: opKind,
        sampleCount: samples,
        maxImages: Math.max(samples, 4),
        estimatedAnlas: cost.estimatedAnlas,
        stopAnlas: effectiveStopAnlas,
        opusFreeEligible: cost.opusFreeEligible,
        width,
        height,
        steps,
        cfgScale: 5.5,
        sampler: 'k_euler_ancestral',
        compiledPrompt: promptToSend,
        negativePrompt: effectiveNegativePrompt,
        ...(props.composerHandoff?.charCaptions?.length
          ? { charCaptions: props.composerHandoff.charCaptions }
          : {}),
        ...(typeof props.composerHandoff?.useCoords === 'boolean'
          ? { useCoords: props.composerHandoff.useCoords }
          : {}),
        ...(derive?.assetId ? { sourceAssetId: derive.assetId } : {}),
        ...(props.exportedMaskBase64 ? { maskBase64: props.exportedMaskBase64 } : {}),
      });
      if (!res.ok) {
        setPipelineHandoffNotice({
          intent: 'error',
          message: t('imageStudio.workbench.batch.proposeFailed', {
            reason: res.error || t('imageStudio.unknown'),
          }),
        });
        return;
      }
      await refreshVisualOperationQueue?.(projectId);
      setPipelineHandoffNotice({
        intent: 'success',
        message: t('imageStudio.workbench.compose.directProposeSuccess', {
          stopAnlas: effectiveStopAnlas,
          estimated: res.data.estimatedAnlas,
        }),
      });
      props.onNavigateToBatchQueue?.();
    } catch (err) {
      setPipelineHandoffNotice({
        intent: 'error',
        message: t('imageStudio.workbench.batch.proposeFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setPipelineHandoffBusy(false);
    }
  };

  const activeAtlasSnapshot =
    atlasSnapshot &&
    (!atlasSnapshotProjectPath || sameProjectPath(atlasSnapshotProjectPath, props.projectPath))
      ? atlasSnapshot
      : null;

  const atlasMapOptions = useMemo<MapTargetOption[]>(() => {
    const byId = new Map<string, MapTargetOption>();
    for (const m of activeAtlasSnapshot?.maps ?? []) {
      byId.set(m.mapId, { mapId: m.mapId, title: m.title });
    }
    for (const u of studio.usageTargets ?? []) {
      if (u.target.kind === 'atlas-base-image' && !byId.has(u.target.subjectId)) {
        byId.set(u.target.subjectId, { mapId: u.target.subjectId, title: u.label });
      }
    }
    return [...byId.values()];
  }, [activeAtlasSnapshot, studio.usageTargets]);

  const atlasLandmarkOptions = useMemo<LandmarkTargetOption[]>(() => {
    const list: LandmarkTargetOption[] = [];
    const seenIds = new Set<string>();
    for (const u of studio.usageTargets ?? []) {
      if (u.target.kind === 'atlas-landmark-visual') {
        seenIds.add(u.target.subjectId);
        list.push({
          key: `usage:${u.target.subjectId}:${u.target.slot}`,
          id: u.target.subjectId,
          label: u.label,
          usageTarget: u.target,
        });
      }
    }
    for (const loc of activeAtlasSnapshot?.locationBindings ?? []) {
      if (seenIds.has(loc.objectId) || (loc.locationId && seenIds.has(loc.locationId))) continue;
      seenIds.add(loc.objectId);
      list.push({
        key: `obj:${loc.objectId}`,
        id: loc.objectId,
        label: loc.title,
      });
    }
    if (Array.isArray(assetCards)) {
      for (const card of assetCards) {
        if (!card || typeof card !== 'object') continue;
        const rec = card as Record<string, unknown>;
        const id = typeof rec.id === 'string' ? rec.id.trim() : '';
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        if (rec.type !== 'location' || !id || !name || seenIds.has(id)) continue;
        seenIds.add(id);
        list.push({ key: `card:${id}`, id, label: name });
      }
    }
    return list;
  }, [studio.usageTargets, activeAtlasSnapshot, assetCards]);

  const executeAdoptBaseImage = async (mapId: string, relativePath: string) => {
    setAtlasActionBusy(true);
    try {
      const result = await adoptAssetAsBaseImage(props.projectPath, { mapId, relativePath });
      if (!result.ok) {
        showToast(
          t('imageStudio.atlas.baseImageFailed', {
            reason: result.message || t('imageStudio.unknown'),
          }),
          'error',
        );
        return;
      }
      setBaseMapDialog(null);
      showToast(t('imageStudio.atlas.baseImageAdopted'), 'success');
      focusWorldMap?.(
        props.projectPath,
        { kind: 'base-image-align', assetRelativePath: relativePath, mapId: result.mapId || mapId },
        { returnOrigin: { page: 'image_gen', label: t('imageStudio.title') } },
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      showToast(t('imageStudio.atlas.baseImageFailed', { reason }), 'error');
    } finally {
      setAtlasActionBusy(false);
    }
  };

  const handleSetAtlasBaseClick = (relativePath: string) => {
    if (atlasMapOptions.length === 0) {
      showToast(t('imageStudio.atlas.noAtlasMap'), 'warning');
      return;
    }
    if (atlasMapOptions.length === 1) {
      void executeAdoptBaseImage(atlasMapOptions[0].mapId, relativePath);
      return;
    }
    const preferred =
      props.atlasBrief?.sourceMapId &&
      atlasMapOptions.some((m) => m.mapId === props.atlasBrief?.sourceMapId)
        ? props.atlasBrief.sourceMapId
        : atlasMapOptions[0].mapId;
    setBaseMapDialog({ relativePath, selectedMapId: preferred });
  };

  const handleOpenBindLandmark = (assetId: string, relativePath: string) => {
    if (atlasLandmarkOptions.length === 0) {
      showToast(t('imageStudio.atlas.noAtlasLocation'), 'warning');
      return;
    }
    const preferredOption =
      atlasLandmarkOptions.find(
        (opt) =>
          opt.id === props.atlasBrief?.objectId || opt.id === props.atlasBrief?.locationCardId,
      ) ?? atlasLandmarkOptions[0];
    setLandmarkDialog({ assetId, relativePath, selectedKey: preferredOption.key });
  };

  const handleConfirmBindLandmark = async () => {
    if (!landmarkDialog) return;
    const dialogSnapshot = landmarkDialog;
    const option = atlasLandmarkOptions.find((opt) => opt.key === dialogSnapshot.selectedKey);
    if (!option) return;
    const targetProjectPath = props.projectPath;
    const targetProjectId = projectId;
    const isStillActive = () =>
      mountedRef.current &&
      sameProjectPath(useAppStore.getState().currentProject?.path, targetProjectPath);
    setAtlasActionBusy(true);
    try {
      let targetAssetId = dialogSnapshot.assetId;
      if (option.usageTarget) {
        await operations.adopt(dialogSnapshot.assetId, option.usageTarget);
        if (!isStillActive()) return;
      } else if (targetProjectId) {
        const rawAssets = await listAssets(targetProjectId);
        if (!isStillActive()) return;
        const existingAssets = Array.isArray(rawAssets) ? rawAssets : [];
        const normalizedTargetRel = normalizeAssetRelativePath(dialogSnapshot.relativePath);
        const matchedAsset =
          existingAssets.find((item) => item?.assetId === dialogSnapshot.assetId) ??
          (normalizedTargetRel
            ? existingAssets.find(
                (item) => normalizeAssetRelativePath(item?.relativePath) === normalizedTargetRel,
              )
            : undefined);
        targetAssetId = matchedAsset?.assetId ?? dialogSnapshot.assetId;
        await updateAsset(targetProjectId, targetAssetId, {
          summary: upsertAtlasLandmarkRef(matchedAsset?.summary, option.id, option.label),
        });
        if (!isStillActive()) return;
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('closure:atlas-landmark-bound', {
            detail: {
              projectPath: targetProjectPath,
              assetId: targetAssetId,
              relativePath: dialogSnapshot.relativePath,
              targetId: option.id,
              label: option.label,
            },
          }),
        );
      }
      setLandmarkDialog(null);
      showToast(t('imageStudio.atlas.landmarkBound', { name: option.label }), 'success');
    } catch (err) {
      if (!isStillActive()) return;
      const reason = err instanceof Error ? err.message : String(err);
      showToast(t('imageStudio.atlas.landmarkBindFailed', { reason }), 'error');
    } finally {
      if (mountedRef.current) setAtlasActionBusy(false);
    }
  };

  const view = operations.operation;
  const prepared = operations.preparation;
  const sourceEntry = studio.sourceEntries?.find((entry) => entry.context.sourceId === sourceId);
  const historyEntry = studio.operations?.entries.find(
    (entry) => JSON.stringify(entry.handle) === historyId,
  );
  const sourceLabel = (id: string | null) =>
    studio.sourceEntries?.find((entry) => entry.context.sourceId === id)?.label ??
    id ??
    t('imageStudio.unknown');
  const blocked = props.blocked || operations.busy;
  const configured = props.config.keys.flatMap((key) =>
    key.models
      .filter(
        (entry) =>
          entry.enabled &&
          entry.capability === 'image' &&
          (key.protocol === 'openai-compatible' || key.protocol === 'codex-cli'),
      )
      .map((entry) => ({
        ref: { keyId: key.id, modelId: entry.id },
        label: `${key.name} · ${entry.alias}`,
      })),
  );
  const version = operations.versions.find((entry) => entry.id === versionId);
  const maximum = prepared?.capabilities.admittedSamples ?? 1;
  const running =
    view?.attempts.some((attempt) => attempt.state === 'pending' || attempt.state === 'running') ===
      true ||
    view?.planningStatus?.state === 'planning' ||
    view?.phase === 'queued';
  const unknown =
    view?.attempts.some((attempt) => attempt.state === 'unknown') === true ||
    view?.planningStatus?.state === 'unknown';
  const selected = view?.candidates.find(
    (candidate) => candidate.candidateId === view.selectedCandidateId,
  );
  const sameTarget =
    prepared &&
    view &&
    prepared.target.connectionId === view.target.connectionId &&
    prepared.target.modelId === view.target.modelId &&
    prepared.target.configurationRevision === view.target.configurationRevision &&
    prepared.target.executionIdentity === view.target.executionIdentity;
  const canRefine = Boolean(
    sameTarget &&
      prepared.capabilities.referenceEdit === 'configured' &&
      prepared.capabilities.managedReferences?.base,
  );
  const canInpaint = Boolean(sameTarget && prepared.capabilities.managedReferences?.inpaint);
  const directions = method === 'intent' ? Number(directionCount) : 1;
  const exploration = directions * samples;
  const maxImages = Number(limit ?? String(exploration + samples));
  const controlsValid =
    Number.isInteger(directions) &&
    directions >= 1 &&
    directions <= 32 &&
    Number.isSafeInteger(maxImages) &&
    maxImages > 0 &&
    maxImages >= exploration;
  const canSubmit =
    !blocked &&
    prepared &&
    version &&
    samples <= maximum &&
    !running &&
    !unknown &&
    !operations.submissionUnconfirmed &&
    controlsValid;
  const cover = studio.usageTargets?.find((entry) => entry.target.kind === 'project-cover');
  const otherUses =
    studio.usageTargets?.filter((entry) => entry.target.kind !== 'project-cover') ?? [];
  const chosenUse = otherUses.find((entry) => JSON.stringify(entry.target) === usageId);

  const hasHandoffContext = Boolean(
    effectiveCompiledPrompt || props.exportedMaskBase64 || props.deriveRequest,
  );

  return (
    <PanelShell surface="chrome" className={styles.root} data-studio-operation="true">
      <PanelBody className={styles.body}>
        <div className={styles.stack}>
          {hasHandoffContext && (
            <div className="vs-surface-subtle" data-testid="vs-ops-handoff-card">
              {props.deriveRequest && (
                <div className="vs-row-between" data-testid="vs-ops-derive-banner">
                  <div className="vs-row">
                    <Badge appearance="filled" color="brand">
                      {t(
                        props.deriveRequest.kind === 'inpaint'
                          ? 'imageStudio.workbench.detail.deriveInpaint'
                          : props.deriveRequest.kind === 'lighting_variant'
                            ? 'imageStudio.workbench.detail.deriveLighting'
                            : 'imageStudio.workbench.detail.deriveOutpaint',
                      )}
                    </Badge>
                    <span className="vs-muted" data-testid="vs-ops-derive-source">
                      {t('imageStudio.operation.deriveSourceAsset', {
                        assetId: props.deriveRequest.assetId,
                      })}
                    </span>
                  </div>
                  {props.onClearDeriveRequest && (
                    <Button size="small" appearance="subtle" onClick={props.onClearDeriveRequest}>
                      {t('imageStudio.atlas.dismissBanner')}
                    </Button>
                  )}
                </div>
              )}
              {props.exportedMaskBase64 && (
                <div className="vs-row-between" data-testid="vs-ops-mask-banner">
                  <span className="vs-pill vs-pill--mask">
                    {t('imageStudio.operation.exportedMaskAttached')}
                  </span>
                  {props.onClearExportedMask && (
                    <Button size="small" appearance="subtle" onClick={props.onClearExportedMask}>
                      {t('imageStudio.atlas.dismissBanner')}
                    </Button>
                  )}
                </div>
              )}
              {effectiveCompiledPrompt && (
                <div className="vs-stack-sm" data-testid="vs-ops-compiled-prompt-card">
                  <div className="vs-row-between">
                    <strong className="vs-capsule-label">
                      {t('imageStudio.workbench.compose.compiledPreview')}
                    </strong>
                    <span className="vs-pill" data-testid="vs-ops-stop-anlas-pill">
                      {`${t('imageStudio.workbench.compose.stopAnlasLabel')}: ${effectiveStopAnlas} Anlas`}
                    </span>
                  </div>
                  <pre className="vs-code-block">{effectiveCompiledPrompt}</pre>
                  <div className="vs-row">
                    <Button
                      size="small"
                      appearance="secondary"
                      disabled={blocked}
                      data-testid="vs-ops-apply-compiled-btn"
                      onClick={() => {
                        setMethod('intent');
                        setIntent(effectiveCompiledPrompt);
                      }}
                    >
                      {t('imageStudio.operation.applyCompiledToIntent')}
                    </Button>
                    <Button
                      size="small"
                      appearance="primary"
                      disabled={blocked || pipelineHandoffBusy}
                      data-testid="vs-ops-propose-pipeline-btn"
                      onClick={() => void handleProposePipelineFromHandoff()}
                    >
                      {t('imageStudio.operation.proposePipelineWithHandoff')}
                    </Button>
                  </div>
                </div>
              )}
              {pipelineHandoffNotice && (
                <AlertBanner
                  intent={pipelineHandoffNotice.intent}
                  data-testid="vs-ops-handoff-notice"
                  data-status-intent={pipelineHandoffNotice.intent}
                >
                  {pipelineHandoffNotice.message}
                </AlertBanner>
              )}
            </div>
          )}

          <div className={styles.row}>
            <Field label={t('imageStudio.operation.sourceContext')} className={styles.field}>
              <Select
                className={styles.control}
                value={sourceId}
                disabled={blocked || !studio.sourceEntries}
                onChange={(event) => setSourceId(event.target.value)}
              >
                <option value="">{t('imageStudio.operation.chooseSource')}</option>
                {studio.sourceEntries?.map((entry) => (
                  <option key={entry.context.sourceId} value={entry.context.sourceId}>
                    {`${entry.label} · ${entry.kind === 'scene' ? t('imageStudio.operation.sceneSource') : entry.cardType ? t(`settingPage.type.${entry.cardType}`) : t('imageStudio.operation.projectSource')}`}
                  </option>
                ))}
              </Select>
            </Field>
            <Button
              disabled={blocked || !sourceEntry}
              onClick={() => {
                if (sourceEntry) void props.openContext(sourceEntry.context);
              }}
            >
              {t('imageStudio.operation.openSource')}
            </Button>
          </div>
          <div className={styles.row}>
            <Field label={t('imageStudio.operation.history')} className={styles.field}>
              <Select
                className={styles.control}
                value={historyId}
                disabled={blocked || !studio.operations?.entries.length}
                onChange={(event) => setHistoryId(event.target.value)}
              >
                <option value="">{t('imageStudio.operation.chooseOperation')}</option>
                {studio.operations?.entries.map((entry) => (
                  <option key={JSON.stringify(entry.handle)} value={JSON.stringify(entry.handle)}>
                    {`${sourceLabel(entry.contextSourceId)} · ${t(`imageStudio.operation.purposeLabel.${entry.start.purpose}`)} · ${entry.start.operationId}`}
                  </option>
                ))}
              </Select>
            </Field>
            <Button
              disabled={blocked || !historyEntry}
              onClick={() => {
                if (historyEntry) void operations.restore(historyEntry.start);
              }}
            >
              {t('imageStudio.operation.restore')}
            </Button>
          </div>
          {!studio.operations && (
            <InlineNotice
              intent="neutral"
              compact
              animated={false}
              role="status"
              className={styles.muted}
            >
              {t('imageStudio.operation.historyUnavailable')}
            </InlineNotice>
          )}
          {studio.operations?.entries.length === 0 && (
            <InlineNotice
              intent="neutral"
              compact
              animated={false}
              role="status"
              className={styles.muted}
            >
              {t('imageStudio.operation.historyEmpty')}
            </InlineNotice>
          )}
          {studio.operations?.hasMore && (
            <p className={styles.muted}>{t('imageStudio.operation.historyWindow')}</p>
          )}
          {historyEntry && <p className={styles.muted}>{t('imageStudio.operation.restoreHint')}</p>}
          <p className={styles.muted}>{t('imageStudio.operation.savedWorkHint')}</p>
          {configured.length === 0 && (
            <div className={styles.row} data-testid="studio-no-target-notice">
              <InlineNotice intent="neutral" compact animated={false} role="status">
                {t('imageStudio.operation.noTarget')}
              </InlineNotice>
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="settings" />}
                data-testid="studio-manage-connection-btn"
                onClick={() => props.manageConnection()}
              >
                {t('imageStudio.operation.connections')}
              </Button>
            </div>
          )}
          <div className={styles.row}>
            <Field label={t('imageStudio.operation.target')} className={styles.field}>
              <Select
                className={styles.control}
                value={model ? JSON.stringify(model) : ''}
                disabled={blocked}
                onChange={(event) => {
                  setModel(
                    configured.find((entry) => JSON.stringify(entry.ref) === event.target.value)
                      ?.ref ?? null,
                  );
                  operations.clearPreparation();
                  setSamples(1);
                }}
              >
                <option value="">{t('imageStudio.operation.chooseTarget')}</option>
                {configured.map((entry) => (
                  <option key={JSON.stringify(entry.ref)} value={JSON.stringify(entry.ref)}>
                    {entry.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Button
              disabled={blocked || !model}
              onClick={() => {
                if (model) void operations.prepareTarget(model);
              }}
            >
              {t('imageStudio.operation.prepare')}
            </Button>
            {configured.length > 0 && (
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="settings" />}
                data-testid="studio-manage-connection-btn"
                onClick={() => props.manageConnection()}
              >
                {t('imageStudio.operation.connections')}
              </Button>
            )}
          </div>
          {prepared && (
            <div className={styles.stack}>
              <p className={styles.muted}>{t('imageStudio.operation.configuredUnverified')}</p>
              <span>{`${t('imageStudio.source')}: ${studio.context?.sourceId ?? ''} · ${studio.context?.sourceRevision ?? ''}`}</span>
              <span>{t('imageStudio.operation.sampleLimit', { count: maximum })}</span>
            </div>
          )}
          <Field label={t('imageStudio.operation.method')}>
            <Select
              value={method}
              disabled={blocked}
              onChange={(event) => {
                if (event.target.value === 'saved' || event.target.value === 'intent')
                  setMethod(event.target.value);
              }}
            >
              <option value="saved">{t('imageStudio.operation.savedMethod')}</option>
              <option value="intent">{t('imageStudio.operation.intentMethod')}</option>
            </Select>
          </Field>
          {method === 'intent' && (
            <div className={styles.stack}>
              <Field
                label={t('imageStudio.operation.intent')}
                hint={t('imageStudio.operation.intentHint')}
              >
                <Textarea
                  className={styles.control}
                  value={intent}
                  maxLength={8000}
                  disabled={blocked}
                  resize="vertical"
                  onChange={(_, data) => setIntent(data.value)}
                />
              </Field>
              <Field label={t('imageStudio.operation.directionCount')}>
                <Input
                  type="number"
                  min={1}
                  max={32}
                  value={directionCount}
                  disabled={blocked}
                  onChange={(_, data) => setDirectionCount(data.value)}
                />
              </Field>
            </div>
          )}
          <div className={styles.row}>
            <Field label={t('imageStudio.operation.workVersion')} className={styles.field}>
              <Select
                className={styles.control}
                value={versionId}
                disabled={blocked}
                onChange={(event) => setVersionId(event.target.value)}
              >
                <option value="">{t('imageStudio.operation.chooseWork')}</option>
                {operations.versions.map((entry) => (
                  <option
                    key={entry.id}
                    value={entry.id}
                  >{`${entry.branchName} · ${entry.number}`}</option>
                ))}
              </Select>
            </Field>
            <Button disabled={blocked} onClick={() => void operations.loadVersions()}>
              {t('imageStudio.operation.loadWorks')}
            </Button>
            <Field label={t('imageStudio.operation.purpose')}>
              <Select
                value={purpose}
                disabled={blocked}
                onChange={(event) => {
                  const value = imageOperationStartSchema.shape.purpose.options.find(
                    (option) => option === event.target.value,
                  );
                  if (value) setPurpose(value);
                }}
              >
                {imageOperationStartSchema.shape.purpose.options.map((value) => (
                  <option key={value} value={value}>
                    {t(`imageStudio.operation.purposeLabel.${value}`)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label={t(
                method === 'intent'
                  ? 'imageStudio.operation.variantsPerDirection'
                  : 'imageStudio.operation.samples',
              )}
            >
              <Select
                value={String(samples)}
                disabled={blocked}
                onChange={(event) => setSamples(Number(event.target.value))}
              >
                {[1, 2, 3]
                  .filter((value) => value <= maximum)
                  .map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
              </Select>
            </Field>
            <Field
              label={t('imageStudio.operation.maxImages')}
              hint={t('imageStudio.operation.maxImagesHint')}
            >
              <Input
                type="number"
                min={1}
                max={Number.MAX_SAFE_INTEGER}
                value={limit ?? String(exploration + samples)}
                disabled={blocked}
                onChange={(_, data) => setLimit(data.value)}
              />
            </Field>
          </div>
          <StudioManagedReferences
            studio={studio}
            preparation={prepared}
            styles={styles}
            t={t}
            disabled={blocked || running || unknown || operations.submissionUnconfirmed}
            save={props.saveReference}
          />
          {!controlsValid && (
            <InlineNotice intent="neutral" compact animated={false} role="status">
              {t('imageStudio.operation.limitInvalid')}
            </InlineNotice>
          )}
          <Button
            appearance="primary"
            disabled={!canSubmit || (method === 'intent' && !intent.trim())}
            onClick={() => {
              if (!version || !model) return;
              if (method === 'intent')
                void operations.plan({
                  baseWorkVersionId: version.id,
                  model,
                  intent,
                  purpose,
                  directionCount: directions,
                  variantsPerDirection: samples as 1 | 2 | 3,
                  maxImages,
                });
              else
                void operations.start({
                  workVersionId: version.id,
                  directionId: version.branchId,
                  purpose,
                  samples,
                  maxImages,
                });
            }}
          >
            {t(
              method === 'intent'
                ? 'imageStudio.operation.planGenerate'
                : 'imageStudio.operation.generate',
            )}
          </Button>
          {operations.error && (
            <AlertBanner intent="error" role="alert">
              {operations.error}
            </AlertBanner>
          )}
          {operations.submissionUnconfirmed && (
            <InlineNotice intent="neutral" compact animated={false} role="status">
              <span>{t('imageStudio.operation.unconfirmed')}</span>
              <span>{` · ${(operations.pendingSubmission?.method === 'refine' ? operations.pendingSubmission.actionId : operations.pendingSubmission?.operationId) ?? ''}`}</span>
            </InlineNotice>
          )}
          <div className={styles.row}>
            <Button disabled={blocked} onClick={() => void operations.refresh()}>
              {t('imageStudio.operation.refresh')}
            </Button>
            {view && (
              <Button
                disabled={blocked || view.phase === 'stopped'}
                onClick={() => void operations.stop()}
              >
                {t('imageStudio.operation.stop')}
              </Button>
            )}
          </div>
          {view && (
            <div className={styles.stack}>
              <InlineNotice
                intent="neutral"
                compact
                animated={false}
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                {`${t(`imageStudio.operation.phase.${view.phase === 'interval' ? 'queued' : view.phase}`)} · ${t(
                  'imageStudio.operation.counts',
                  {
                    requested: view.requestedCount,
                    received: view.receivedCount,
                    imported: view.importedCount,
                  },
                )}`}
              </InlineNotice>
              <p
                className={styles.muted}
              >{`${t('imageStudio.operation.activeTarget')}: ${view.target.connectionId} · ${view.target.modelId}`}</p>
              <p>
                {t('imageStudio.operation.acceptedLimit', {
                  maximum: view.maxImages,
                  remaining: view.remainingImages,
                })}
              </p>
              {view.planningStatus && (
                <InlineNotice intent="neutral" compact animated={false} role="status">
                  {t(`imageStudio.operation.planningStatus.${view.planningStatus.state}`)}
                  {view.planningStatus.error ? ` · ${view.planningStatus.error}` : ''}
                </InlineNotice>
              )}
              {unknown && (
                <div className={styles.row} data-testid="studio-unknown-recovery-bar">
                  <InlineNotice intent="neutral" compact animated={false} role="status">
                    {t('imageStudio.operation.unknown')}
                  </InlineNotice>
                  {typeof window !== 'undefined' &&
                    hasDesktopMethod('imageStudio', 'clearUnknown') && (
                      <Button
                        size="small"
                        appearance="secondary"
                        disabled={blocked || clearingUnknown}
                        data-testid="studio-clear-unknown-btn"
                        onClick={() => void handleClearUnknown()}
                      >
                        {t('imageStudio.workbench.batch.reconcileJob')}
                      </Button>
                    )}
                </div>
              )}
              {view.receivedCount < view.requestedCount && view.receivedCount > 0 && (
                <Badge appearance="tint" color="warning">
                  {t('imageStudio.operation.partial')}
                </Badge>
              )}
              {view.attempts.map((attempt) => (
                <p key={attempt.taskId} className={styles.muted}>
                  {t(`imageStudio.operation.attempt.${attempt.state}`)}
                  {attempt.error ? ` · ${attempt.error}` : ''}
                </p>
              ))}
            </div>
          )}
          {view?.plan && (
            <StudioOperationPlan
              plan={view.plan}
              versions={operations.versions}
              busy={blocked}
              readVersions={() => void operations.loadVersions()}
              onLoadIntoComposerTab={props.onLoadIntoComposerTab}
              t={t}
            />
          )}
          <Field label={t('imageStudio.operation.usageTarget')}>
            <Select
              value={usageId}
              disabled={blocked || !otherUses.length}
              onChange={(event) => setUsageId(event.target.value)}
            >
              <option value="">{t('imageStudio.operation.chooseUsageTarget')}</option>
              {otherUses.map((entry) => (
                <option key={JSON.stringify(entry.target)} value={JSON.stringify(entry.target)}>
                  {`${entry.label} · ${t(`imageStudio.operation.usageKind.${entry.target.kind}`)}`}
                </option>
              ))}
            </Select>
          </Field>
          {!studio.usageTargets && (
            <InlineNotice intent="neutral" compact animated={false} role="status">
              {t('imageStudio.operation.usesUnavailable')}
            </InlineNotice>
          )}
          <Field label={t('imageStudio.operation.reviewInstruction')}>
            <Textarea
              className={styles.control}
              value={reviewInstruction}
              disabled={blocked}
              resize="vertical"
              onChange={(_, data) => setReviewInstruction(data.value)}
            />
          </Field>
          {!view?.candidates.length ? (
            <PanelEmpty
              decorated={false}
              title={t('imageStudio.operation.noCandidates')}
              description={t('imageStudio.operation.noCandidatesHint')}
            />
          ) : (
            <div className={styles.gallery}>
              {view.candidates.map((candidate) => {
                const media = studio.media.find(
                  (asset) =>
                    asset.assetId === candidate.assetId &&
                    asset.version === candidate.assetVersion &&
                    asset.sha256 === candidate.contentHash,
                );
                const available =
                  candidate.status === 'imported' &&
                  media &&
                  ['indexed', 'bound', 'notified'].includes(media.stage);
                const observation = operations.observations[candidate.candidateId];
                const reviewed =
                  observation?.assetId === candidate.assetId &&
                  observation.assetVersion === candidate.assetVersion &&
                  observation.contentHash === candidate.contentHash;
                const adopted =
                  cover &&
                  studio.uses.some(
                    (use) =>
                      use.assetId === candidate.assetId && sameUsage(use.target, cover.target),
                  );
                const adoptedOther =
                  chosenUse &&
                  studio.uses.some(
                    (use) =>
                      use.assetId === candidate.assetId && sameUsage(use.target, chosenUse.target),
                  );
                const directionTitle =
                  view.plan?.directions.find((direction) => direction.id === candidate.directionId)
                    ?.title ?? candidate.directionId;
                const matchedVisual = media
                  ? (visualAssets ?? []).find(
                      (a) => a.assetId === media.assetId || a.relativePath === media.relativePath,
                    )
                  : undefined;
                return (
                  <figure
                    className={styles.candidate}
                    key={candidate.candidateId}
                    data-candidate-id={candidate.candidateId}
                  >
                    {media && (
                      <SafeVisualImage
                        src={studioMediaUrl(props.projectPath, media.relativePath)}
                        alt={media.provenance.sourceName}
                        rail={matchedVisual?.rail ?? 'general'}
                        blurOverride={matchedVisual?.blurOverride ?? 'auto'}
                        scopeKey={`op-cand-${candidate.candidateId}-${media.assetId}`}
                        className={styles.preview}
                        imgClassName={styles.preview}
                        t={t}
                        testId={`studio-candidate-img-${candidate.candidateId}`}
                      />
                    )}
                    <figcaption className={styles.candidateHeader}>
                      <span
                        className={styles.candidateTitle}
                      >{`${directionTitle} · ${candidate.sampleId}`}</span>
                      <Badge
                        size="small"
                        appearance="tint"
                        color={
                          candidate.status === 'imported'
                            ? 'informative'
                            : candidate.status === 'missing' || candidate.status === 'invalid'
                              ? 'danger'
                              : 'warning'
                        }
                      >
                        {t(`imageStudio.operation.candidate.${candidate.status}`)}
                      </Badge>
                    </figcaption>
                    {candidate.rawProviderImage && (
                      <p className={styles.muted}>{t('imageStudio.managed.localDerivative')}</p>
                    )}
                    {reviewed ? (
                      <p className={styles.observation}>{observation.observed}</p>
                    ) : (
                      <p className={styles.muted}>{t('imageStudio.operation.notReviewed')}</p>
                    )}
                    <div className={styles.candidateActions}>
                      <Button
                        appearance="primary"
                        size="small"
                        disabled={blocked || !available || !cover || Boolean(adopted)}
                        onClick={() => {
                          if (cover) void operations.adopt(candidate.assetId, cover.target);
                        }}
                      >
                        {t(adopted ? 'imageStudio.used' : 'imageStudio.useCover')}
                      </Button>
                      <Button
                        appearance={chosenUse && !adoptedOther ? 'primary' : 'secondary'}
                        size="small"
                        disabled={blocked || !available || !chosenUse || Boolean(adoptedOther)}
                        onClick={() => {
                          if (chosenUse) void operations.adopt(candidate.assetId, chosenUse.target);
                        }}
                      >
                        {t(
                          adoptedOther
                            ? 'imageStudio.operation.targetUsed'
                            : 'imageStudio.operation.useTarget',
                        )}
                      </Button>
                    </div>
                    <div className={styles.candidateActions}>
                      <Button
                        appearance={
                          candidate.candidateId === view.selectedCandidateId
                            ? 'secondary'
                            : 'subtle'
                        }
                        size="small"
                        disabled={
                          blocked ||
                          !available ||
                          candidate.candidateId === view.selectedCandidateId
                        }
                        aria-pressed={candidate.candidateId === view.selectedCandidateId}
                        onClick={() => void operations.select(candidate.candidateId)}
                      >
                        {t(
                          candidate.candidateId === view.selectedCandidateId
                            ? 'imageStudio.operation.selected'
                            : 'imageStudio.operation.select',
                        )}
                      </Button>
                      <Button
                        appearance="subtle"
                        size="small"
                        disabled={blocked || !available || !reviewInstruction.trim()}
                        onClick={() =>
                          void operations.review(candidate.candidateId, reviewInstruction)
                        }
                      >
                        {t('imageStudio.operation.review')}
                      </Button>
                    </div>
                    {media && (
                      <div className={styles.candidateActions}>
                        <Button
                          appearance="secondary"
                          size="small"
                          icon={<FluentIcon name="globe" />}
                          disabled={blocked || atlasActionBusy || !available}
                          data-testid={`studio-set-atlas-base-${candidate.candidateId}`}
                          onClick={() => handleSetAtlasBaseClick(media.relativePath)}
                        >
                          {t('imageStudio.atlas.setAsBaseImage')}
                        </Button>
                        <Button
                          appearance="subtle"
                          size="small"
                          icon={<FluentIcon name="pin" />}
                          disabled={blocked || atlasActionBusy || !available}
                          data-testid={`studio-bind-atlas-landmark-${candidate.candidateId}`}
                          onClick={() =>
                            handleOpenBindLandmark(candidate.assetId, media.relativePath)
                          }
                        >
                          {t('imageStudio.atlas.bindAsLandmark')}
                        </Button>
                      </div>
                    )}
                  </figure>
                );
              })}
            </div>
          )}
          {selected && (
            <StudioManagedRefine
              key={selected.candidateId}
              selected={selected}
              studio={studio}
              styles={styles}
              t={t}
              disabled={blocked}
              canRefine={canRefine}
              canInpaint={canInpaint}
              submitDisabled={
                !version ||
                running ||
                unknown ||
                operations.submissionUnconfirmed ||
                samples > maximum ||
                (view?.remainingImages ?? 0) < samples ||
                view?.phase !== 'selected'
              }
              refine={(draft) => {
                if (version)
                  void operations.refine({ ...draft, workVersionId: version.id, samples });
              }}
            />
          )}
        </div>
      </PanelBody>
      {baseMapRetained.mounted && baseMapRetained.value && (
        <Dialog
          open={baseMapRetained.open}
          modalType="modal"
          {...baseMapDialogMotion.dialog}
          onOpenChange={(_, data) => {
            if (!data.open && !atlasActionBusy) setBaseMapDialog(null);
          }}
        >
          <DialogSurface
            {...baseMapDialogMotion.surface}
            data-testid="studio-select-atlas-map-dialog"
          >
            <DialogBody>
              <DialogTitle>{t('imageStudio.atlas.selectMapTitle')}</DialogTitle>
              <DialogContent>
                <Field label={t('imageStudio.atlas.selectMapLabel')}>
                  <Select
                    value={baseMapRetained.value.selectedMapId}
                    disabled={atlasActionBusy}
                    data-testid="studio-atlas-map-select"
                    onChange={(event) =>
                      setBaseMapDialog((prev) =>
                        prev ? { ...prev, selectedMapId: event.target.value } : null,
                      )
                    }
                  >
                    {atlasMapOptions.map((m) => (
                      <option key={m.mapId} value={m.mapId}>
                        {m.title}
                      </option>
                    ))}
                  </Select>
                </Field>
              </DialogContent>
              <DialogActions>
                <Button
                  appearance="secondary"
                  disabled={atlasActionBusy}
                  onClick={() => setBaseMapDialog(null)}
                >
                  {t('imageStudio.atlas.cancel')}
                </Button>
                <Button
                  appearance="primary"
                  disabled={
                    atlasActionBusy || !baseMapRetained.open || !baseMapRetained.value.selectedMapId
                  }
                  data-testid="studio-atlas-map-confirm-btn"
                  onClick={() => {
                    if (baseMapDialog) {
                      void executeAdoptBaseImage(
                        baseMapDialog.selectedMapId,
                        baseMapDialog.relativePath,
                      );
                    }
                  }}
                >
                  {t('imageStudio.atlas.selectMapConfirm')}
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
      {landmarkRetained.mounted && landmarkRetained.value && (
        <Dialog
          open={landmarkRetained.open}
          modalType="modal"
          {...landmarkDialogMotion.dialog}
          onOpenChange={(_, data) => {
            if (!data.open && !atlasActionBusy) setLandmarkDialog(null);
          }}
        >
          <DialogSurface
            {...landmarkDialogMotion.surface}
            data-testid="studio-bind-landmark-dialog"
          >
            <DialogBody>
              <DialogTitle>{t('imageStudio.atlas.bindLandmarkTitle')}</DialogTitle>
              <DialogContent>
                <Field label={t('imageStudio.atlas.bindLandmarkLabel')}>
                  <Select
                    value={landmarkRetained.value.selectedKey}
                    disabled={atlasActionBusy}
                    data-testid="studio-atlas-landmark-select"
                    onChange={(event) =>
                      setLandmarkDialog((prev) =>
                        prev ? { ...prev, selectedKey: event.target.value } : null,
                      )
                    }
                  >
                    <option value="">{t('imageStudio.atlas.bindLandmarkPlaceholder')}</option>
                    {atlasLandmarkOptions.map((opt) => (
                      <option key={opt.key} value={opt.key}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              </DialogContent>
              <DialogActions>
                <Button
                  appearance="secondary"
                  disabled={atlasActionBusy}
                  onClick={() => setLandmarkDialog(null)}
                >
                  {t('imageStudio.atlas.cancel')}
                </Button>
                <Button
                  appearance="primary"
                  disabled={atlasActionBusy || !landmarkRetained.value.selectedKey}
                  data-testid="studio-atlas-landmark-confirm-btn"
                  onClick={() => void handleConfirmBindLandmark()}
                >
                  {t('imageStudio.atlas.bindLandmarkConfirm')}
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </PanelShell>
  );
}
