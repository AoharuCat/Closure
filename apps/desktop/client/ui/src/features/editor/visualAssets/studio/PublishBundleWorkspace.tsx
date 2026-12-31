import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BookDistributionProfile,
  ManuscriptExportVisualOptions,
  PublishMetadataPolicy,
  PublishRenameSegment,
  VisualAssetRecord,
} from '@closure/shared-contracts';
import type { ImageStudioView } from '@closure/shared-contracts/contracts/image-studio';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  Input,
  Radio,
  RadioGroup,
  Select,
} from '../../../../shared/components/fluent';
import { captureManuscriptExport } from '../../../../shared/api/manuscriptExport';
import {
  isOptionalVisualToolVulkanBlocked,
  resolveVulkanPrecheckReasonKey,
} from '../../../../shared/api/optionalVisualToolHelpers';
import {
  visualStudioApi,
  type ExportVisualBundleInput,
  type ExportVisualPreflightInput,
  type VisualPublishRunInput,
} from '../../../../shared/api/visualStudioApi';
import { PublishOptionalUpscalersSection } from './PublishOptionalUpscalersSection';
import {
  resolveFallbackProfile,
  resolveManuscriptExportScope,
  type DualTrackExportScope,
} from '../../../../shared/export/exportTrackFilter';
import {
  getCachedWritingRules,
  resolveExportWritingRules,
  subscribeWritingRulesCache,
} from '../../../writing-rules/writingRulesApi';
import { normalizeProjectPathForCompare } from '../../../../shared/store/projectRunBusy';
import { normalizeRelativePathForCompare } from '../../../../shared/store/canonicalProjectPath';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { isSandboxShowcaseMeta } from '../../../tour/sandboxGuard';
import { getAsyncShellBridge } from '../../../../shared/store/chapterDiskDerivation';
import { readVisualAssetMetadataRecord } from './visualStudioWave6Helpers';
import {
  coerceBinaryPayload,
  escapeRegExp,
  inferMimeTypeFromPath,
  joinProjectFilePath,
  normalizeComparePath,
  readExplicitDistributionProfile,
  toProjectRelativeVisualPath,
  triggerBlobDownload,
} from './publishBundlePathUtils';
import {
  getDesktopBridge,
  getDesktopNamespace,
  hasDesktopMethod,
} from '../../../../shared/api/callDesktop';
import { AlertBanner } from '../../../../shared/components/feedback';

export interface PublishBundleWorkspaceProps {
  projectId: string;
  projectPath: string;
  studioUses?: ImageStudioView['uses'];
  t: (key: string, vars?: Record<string, string | number>) => string;
}

interface ExportChapterPayload {
  readonly id: string;
  readonly title: string;
  readonly body: string;
}

function resolveRealBoundChapterId(input: {
  asset: VisualAssetRecord;
  studioUses: ImageStudioView['uses'] | undefined;
  chaptersById: ReadonlyMap<string, string>;
  sceneIdToChapterId: ReadonlyMap<string, string>;
}): string | null {
  const { asset, studioUses, chaptersById, sceneIdToChapterId } = input;
  const resolveTarget = (id: string): string | null => {
    if (chaptersById.has(id)) return id;
    const fromScene = sceneIdToChapterId.get(id);
    return fromScene && chaptersById.has(fromScene) ? fromScene : null;
  };
  if (Array.isArray(studioUses)) {
    for (const use of studioUses) {
      if (use.assetId !== asset.assetId || use.target.kind !== 'scene-illustration') continue;
      const hit = resolveTarget(use.target.subjectId);
      if (hit) return hit;
    }
  }
  const meta = readVisualAssetMetadataRecord(asset);
  for (const key of [
    'chapterId',
    'boundChapterId',
    'targetChapterId',
    'sceneId',
    'targetSubjectId',
  ] as const) {
    const val = meta[key];
    if (typeof val === 'string') {
      const hit = resolveTarget(val.trim());
      if (hit) return hit;
    }
  }
  const haystack = `${asset.assetId} ${asset.relativePath}`;
  for (const chapterId of chaptersById.keys()) {
    if (
      new RegExp(`(^|[^a-zA-Z0-9])${escapeRegExp(chapterId)}([^a-zA-Z0-9]|$)`, 'i').test(haystack)
    ) {
      return chapterId;
    }
  }
  return null;
}

/** Publish & Derivative Bundler. */
export function PublishBundleWorkspace({
  projectId,
  projectPath,
  studioUses,
  t,
}: PublishBundleWorkspaceProps) {
  const currentProject = useAppStore((s) => s.currentProject);
  const isReadOnly = isSandboxShowcaseMeta(currentProject);
  const visualAssets = useVisualStudioStore((s) => s.visualAssets);
  const optionalTools = useVisualStudioStore((s) => s.visualOptionalTools);
  const preflightReport = useVisualStudioStore((s) => s.visualExportPreflight);
  const preflightLoading = useVisualStudioStore((s) => s.visualExportPreflightLoading);
  const preflightError = useVisualStudioStore((s) => s.visualExportPreflightError);
  const runVisualExportPreflight = useVisualStudioStore((s) => s.runVisualExportPreflight);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale) ?? 'zh-CN';
  const novelChapters = useAppStore((s) => s.novelChapters);
  const creativeFields = useAppStore((s) => s.creativeFields);
  const sceneGraphCommitted = useAppStore((s) => s.sceneGraphCommitted);
  const visualAuthoritativeAllowAdult = useVisualStudioStore(
    (s) => s.visualAuthoritativeAllowAdult,
  );
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const projectOpenEpoch = useAppStore((s) => s.projectOpenEpoch);

  const [metadataPolicy, setMetadataPolicy] = useState<PublishMetadataPolicy>(
    'wipe_all_for_public_release',
  );
  const [dualTrackScope, setDualTrackScope] = useState<DualTrackExportScope>('public_only');
  const [ipcProfile, setIpcProfile] = useState<BookDistributionProfile | null>(null);
  const [cacheTick, setCacheTick] = useState(0);
  const [outputFormat, setOutputFormat] = useState<'png' | 'jpeg' | 'webp'>('png');
  const [selectedUpscaler, setSelectedUpscaler] = useState<
    '' | 'realesrgan_ncnn_vulkan' | 'waifu2x_caffe'
  >('');
  const [writeNullComment, setWriteNullComment] = useState(true);
  const [includeDate, setIncludeDate] = useState(true);
  const [includeSequence, setIncludeSequence] = useState(true);
  const [outputDir, setOutputDir] = useState(
    () => `${projectPath.replace(/[\\/]+$/, '')}/exports/visuals`,
  );
  const [busy, setBusy] = useState(false);
  const [resultNotice, setResultNotice] = useState('');
  const [errorNotice, setErrorNotice] = useState('');

  useEffect(
    () =>
      subscribeWritingRulesCache(() => {
        if (!getCachedWritingRules(projectPath)) setIpcProfile(null);
        setCacheTick((n) => n + 1);
      }),
    [projectPath],
  );

  useEffect(() => {
    let cancelled = false;
    setIpcProfile(null);
    setDualTrackScope('public_only');
    setOutputDir(`${projectPath.replace(/[\\/]+$/, '')}/exports/visuals`);
    setResultNotice('');
    setErrorNotice('');
    if (projectPath) {
      void resolveExportWritingRules(projectPath).then((cfg) => {
        if (!cancelled && cfg) setIpcProfile(cfg.bookDistributionProfile);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [projectPath, projectOpenEpoch]);

  const resolveEffectiveProfile = useCallback(
    (overrideProfile?: BookDistributionProfile | null): BookDistributionProfile => {
      const cached = getCachedWritingRules(projectPath)?.bookDistributionProfile;
      const storeRules =
        projectWritingRulesByPath?.[normalizeProjectPathForCompare(projectPath)]
          ?.bookDistributionProfile;
      const explicit =
        overrideProfile ??
        cached ??
        storeRules ??
        ipcProfile ??
        readExplicitDistributionProfile(currentProject) ??
        readExplicitDistributionProfile(
          (creativeFields as Record<string, unknown> | undefined)?.overview,
        );
      if (explicit) return explicit;
      if (visualAuthoritativeAllowAdult) return 'dual_track_hybrid';
      return resolveFallbackProfile(
        currentProject,
        creativeFields as Record<string, unknown> | undefined,
      );
    },
    [
      projectPath,
      projectWritingRulesByPath,
      ipcProfile,
      currentProject,
      creativeFields,
      visualAuthoritativeAllowAdult,
    ],
  );

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const effectiveProfile = useMemo(
    () => resolveEffectiveProfile(),
    [resolveEffectiveProfile, cacheTick],
  );

  const bookTitle = currentProject?.name || t('imageStudio.workbench.publish.untitledBook');

  const activeAssets = useMemo(
    () => (visualAssets ?? []).filter((a) => !a.deletedAt),
    [visualAssets],
  );
  const upscalers = useMemo(
    () =>
      optionalTools.filter(
        (tool) => tool.meta.category === 'upscaler' && tool.platformSupported !== false,
      ),
    [optionalTools],
  );
  const readyUpscalers = useMemo(
    () =>
      upscalers.filter(
        (tool) =>
          tool.installed &&
          tool.executableReady !== false &&
          !isOptionalVisualToolVulkanBlocked(tool),
      ),
    [upscalers],
  );

  const buildExportBindings = useCallback(
    (publicOnly: boolean): Record<string, unknown> => {
      const isPublicRelease = publicOnly || metadataPolicy === 'wipe_all_for_public_release';
      const isBlockedCover = (a: VisualAssetRecord): boolean =>
        Boolean(a.deletedAt) ||
        (publicOnly && a.rail === 'adult_only') ||
        (isPublicRelease && a.blurOverride === 'force_blur');
      const coverRelFromMeta = currentProject?.coverImage
        ? toProjectRelativeVisualPath(projectPath, currentProject.coverImage)
        : null;
      const coverRelKey = coverRelFromMeta
        ? normalizeRelativePathForCompare(coverRelFromMeta, { basePath: projectPath })
        : null;
      const matchedCoverAsset = activeAssets.find((a) => {
        if (isBlockedCover(a)) return false;
        const relKey = normalizeRelativePathForCompare(a.relativePath, { basePath: projectPath });
        if (coverRelKey && relKey === coverRelKey) return true;
        const meta = readVisualAssetMetadataRecord(a);
        if (
          meta.targetSlot === 'cover' ||
          meta.assetClass === 'book_cover' ||
          a.originKind === 'poster_export'
        )
          return true;
        const relLower = a.relativePath.replace(/\\/g, '/').toLowerCase();
        return (
          a.assetId.toLowerCase().includes('cover') ||
          relLower.includes('book-cover') ||
          relLower.includes('/covers/')
        );
      });
      const metaCoverBlocked = Boolean(
        coverRelKey &&
          (visualAssets ?? []).some(
            (a) =>
              normalizeRelativePathForCompare(
                toProjectRelativeVisualPath(projectPath, a.relativePath),
                {
                  basePath: projectPath,
                },
              ) === coverRelKey && isBlockedCover(a),
          ),
      );
      const cover = matchedCoverAsset
        ? {
            assetId: matchedCoverAsset.assetId,
            relativePath: toProjectRelativeVisualPath(projectPath, matchedCoverAsset.relativePath),
            mimeType: matchedCoverAsset.mimeType,
            width: matchedCoverAsset.width,
            height: matchedCoverAsset.height,
            adopted: true,
            adultOnly: matchedCoverAsset.rail === 'adult_only',
          }
        : coverRelFromMeta && !metaCoverBlocked
          ? {
              assetId: 'project-cover',
              relativePath: coverRelFromMeta,
              mimeType: inferMimeTypeFromPath(coverRelFromMeta),
              adopted: true,
            }
          : null;

      const chaptersList = novelChapters ?? [];
      const chaptersById = new Map<string, string>();
      for (const ch of chaptersList) {
        chaptersById.set(ch.id, ch.id);
      }

      const sceneIdToChapterId = new Map<string, string>();
      const rawGraph = (sceneGraphCommitted?.graph ??
        (creativeFields && typeof creativeFields === 'object'
          ? (creativeFields as { scene_graph?: unknown }).scene_graph
          : null)) as { nodes?: unknown } | null;
      if (rawGraph && Array.isArray(rawGraph.nodes)) {
        for (const rawNode of rawGraph.nodes) {
          if (!rawNode || typeof rawNode !== 'object') continue;
          const node = rawNode as Record<string, unknown>;
          const sid = typeof node.id === 'string' ? node.id.trim() : '';
          const chId =
            typeof node.chapterId === 'string' && node.chapterId.trim()
              ? node.chapterId.trim()
              : typeof node.episodeId === 'string' && node.episodeId.trim()
                ? node.episodeId.trim()
                : '';
          if (sid && chId) {
            sceneIdToChapterId.set(sid, chId);
          }
        }
      }

      // P1-17: Strictly match real chapter bindings (NEVER pair by array index `chaptersList[idx]`)
      const chapterIllustrations: Array<{
        chapterId: string;
        placement: 'scene_break';
        asset: {
          assetId: string;
          relativePath: string;
          mimeType: VisualAssetRecord['mimeType'];
          width: number;
          height: number;
          adopted: boolean;
          adultOnly: boolean;
        };
      }> = [];

      for (const asset of activeAssets) {
        if (matchedCoverAsset && asset.assetId === matchedCoverAsset.assetId) continue;
        if (
          (isPublicRelease && asset.blurOverride === 'force_blur') ||
          (publicOnly && asset.rail === 'adult_only')
        )
          continue;
        const boundChapterId = resolveRealBoundChapterId({
          asset,
          studioUses,
          chaptersById,
          sceneIdToChapterId,
        });
        if (!boundChapterId) continue;
        chapterIllustrations.push({
          chapterId: boundChapterId,
          placement: 'scene_break',
          asset: {
            assetId: asset.assetId,
            relativePath: toProjectRelativeVisualPath(projectPath, asset.relativePath),
            mimeType: asset.mimeType,
            width: asset.width,
            height: asset.height,
            adopted: true,
            adultOnly: asset.rail === 'adult_only',
          },
        });
      }

      return {
        ...(cover ? { cover } : {}),
        ...(chapterIllustrations.length > 0 ? { chapterIllustrations } : {}),
      };
    },
    [
      currentProject?.coverImage,
      activeAssets,
      visualAssets,
      metadataPolicy,
      projectPath,
      novelChapters,
      studioUses,
      sceneGraphCommitted,
      creativeFields,
    ],
  );

  const renameSegments = useMemo<PublishRenameSegment[]>(() => {
    const segs: PublishRenameSegment[] = [{ kind: 'book_title' }, { kind: 'subject_name' }];
    if (includeDate) segs.push({ kind: 'date', format: 'YYYYMMDD' });
    if (includeSequence) segs.push({ kind: 'sequence', padWidth: 3 });
    return segs;
  }, [includeDate, includeSequence]);

  const previewFileName = useMemo(() => {
    const parts = [bookTitle, t('imageStudio.workbench.publish.previewCoverLabel')];
    if (includeDate) parts.push('20261120');
    if (includeSequence) parts.push('001');
    const ext = outputFormat === 'jpeg' ? 'jpg' : outputFormat;
    return `${parts.join('_')}.${ext}`;
  }, [bookTitle, includeDate, includeSequence, outputFormat, t]);

  const buildVisualExportOptions = (publicOnly: boolean): ManuscriptExportVisualOptions => ({
    includeCover: true,
    includeVolumeCovers: true,
    includeChapterIllustrations: true,
    includeSceneIllustrations: true,
    includeCharacterGallery: false,
    includeAtlasInserts: false,
    publicOnlyRedaction: publicOnly,
    wipePrivatePromptMetadata: publicOnly || metadataPolicy === 'wipe_all_for_public_release',
    maxImageLongEdgePx: 1600,
    markdownImageMode: 'bundle_zip_with_images',
  });

  const resolveLiveExportScope = async () => {
    const resolved = await resolveExportWritingRules(projectPath);
    if (resolved) setIpcProfile(resolved.bookDistributionProfile);
    const profile = resolveEffectiveProfile(resolved?.bookDistributionProfile ?? null);
    const liveScope = resolveManuscriptExportScope(profile, dualTrackScope);
    return { profile, liveScope, publicOnly: liveScope !== 'full_archive' };
  };

  const loadRealProjectChapters = async (
    visualOptions: ManuscriptExportVisualOptions,
  ): Promise<ExportChapterPayload[]> => {
    const storeState = useAppStore.getState();
    const activeProject = storeState.currentProject;
    const effectivePath = activeProject?.path || projectPath;
    const effectiveRegistryId = activeProject?.projectId || projectId;

    if (
      typeof window !== 'undefined' &&
      hasDesktopMethod('fs', 'captureManuscriptExportSnapshot') &&
      effectivePath &&
      effectiveRegistryId
    ) {
      if (typeof storeState.flushDirty === 'function') {
        const saved = await storeState.flushDirty();
        if (saved.failed.length > 0 || saved.error) {
          throw new Error(saved.error || t('imageStudio.workbench.publish.flushDirtyFailed'));
        }
      }
      const snapshot = await captureManuscriptExport({
        projectPath: effectivePath,
        registryId: effectiveRegistryId,
        visualOptions,
      });
      return snapshot.chapters.map((ch) => ({
        id: ch.id,
        title: ch.title,
        body: ch.body,
      }));
    }

    const chaptersMeta = storeState.novelChapters ?? novelChapters ?? [];
    if (chaptersMeta.length === 0) {
      return [];
    }

    const openFiles = storeState.openFiles ?? [];
    const readFileFn =
      typeof window !== 'undefined' && hasDesktopMethod('fs', 'readFile')
        ? getDesktopNamespace('fs')?.readFile?.bind(getDesktopBridge())
        : null;

    const resolved: ExportChapterPayload[] = [];
    for (const ch of chaptersMeta) {
      const sortedSections = [...(ch.sections ?? [])].sort((a, b) => a.sortOrder - b.sortOrder);
      const sectionFiles =
        sortedSections.length > 0
          ? sortedSections.map((sec) => sec.contentFile).filter(Boolean)
          : [`chapters/${ch.id}.md`];

      const parts: string[] = [];
      for (const relFile of sectionFiles) {
        const fullPath = joinProjectFilePath(effectivePath, relFile);
        const normTarget = normalizeComparePath(fullPath);
        const openTab = openFiles.find(
          (tab) => !tab.unloaded && normalizeComparePath(tab.path) === normTarget,
        );
        if (openTab && typeof openTab.content === 'string') {
          if (openTab.content.trim()) parts.push(openTab.content);
          continue;
        }
        if (readFileFn) {
          const diskText = await readFileFn(fullPath);
          if (typeof diskText === 'string' && diskText.trim()) {
            parts.push(diskText);
          }
        }
      }

      if (parts.length > 0) {
        resolved.push({
          id: ch.id,
          title: ch.title,
          body: parts.join('\n\n'),
        });
      }
    }
    return resolved;
  };

  const handleRunPreflight = async () => {
    setResultNotice('');
    setErrorNotice('');
    try {
      const { profile, liveScope, publicOnly } = await resolveLiveExportScope();
      const visualOptions = buildVisualExportOptions(publicOnly);
      const realChapters = await loadRealProjectChapters(visualOptions);
      await runVisualExportPreflight?.({
        projectPath,
        bindings: buildExportBindings(publicOnly),
        visualOptions,
        chapters: realChapters,
        exportScope: liveScope,
        bookDistributionProfile: profile,
      } as ExportVisualPreflightInput);
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunPublish = async () => {
    setBusy(true);
    setResultNotice('');
    setErrorNotice('');
    try {
      const { profile, liveScope, publicOnly } = await resolveLiveExportScope();
      const isPublicRelease = publicOnly || metadataPolicy === 'wipe_all_for_public_release';
      // P1-17 & R17: Strictly filter soft-deleted assets, exclude force_blur & adult_only in public release, NEVER fabricate `'cover-asset'`
      const eligibleAssetIds = activeAssets
        .filter(
          (a) => !isPublicRelease || (a.blurOverride !== 'force_blur' && a.rail !== 'adult_only'),
        )
        .map((a) => a.assetId);
      if (eligibleAssetIds.length === 0) {
        setErrorNotice(t('imageStudio.workbench.publish.noActiveAssetsError'));
        return;
      }
      if (selectedUpscaler && !readyUpscalers.some((tool) => tool.toolId === selectedUpscaler)) {
        const selectedTool = upscalers.find((tool) => tool.toolId === selectedUpscaler);
        if (selectedTool && isOptionalVisualToolVulkanBlocked(selectedTool)) {
          setErrorNotice(
            t(resolveVulkanPrecheckReasonKey(selectedTool.vulkanPrecheck?.reasonCode)),
          );
        } else {
          setErrorNotice(t('imageStudio.workbench.publish.upscalerNotReadyError'));
        }
        return;
      }

      const res = await visualStudioApi.publishRun({
        projectPath,
        bookTitle,
        exportScope: liveScope,
        bookDistributionProfile: profile,
        publicOnlyRedaction: isPublicRelease,
        excludeForceBlur: isPublicRelease,
        request: {
          jobId: `publish-${Date.now()}`,
          projectId,
          sourceAssetIds: eligibleAssetIds,
          useHardlinkStaging: true,
          detachBeforeWrite: true,
          ...(selectedUpscaler
            ? {
                upscale: {
                  enabled: true,
                  toolId: selectedUpscaler,
                  modelId:
                    selectedUpscaler === 'waifu2x_caffe'
                      ? 'waifu2x-cunet'
                      : 'realesrgan-x4plus-anime',
                  scale: 2,
                },
              }
            : {}),
          metadataPolicy,
          writeNullCommentOnWipe: writeNullComment,
          stripJpegExifAndXmp: true,
          outputFormat,
          renameSegments,
          outputDir,
        },
      } as VisualPublishRunInput);
      if (!res.ok) {
        setErrorNotice(res.error || t('imageStudio.workbench.publish.publishRunFailed'));
        return;
      }
      setResultNotice(
        t('imageStudio.workbench.publish.publishRunSuccess', {
          count: res.data.artifacts.length,
          detached: res.data.detachedCount,
          dir: outputDir,
        }),
      );
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExportBundle = async (format: 'epub3' | 'pdf') => {
    setBusy(true);
    setResultNotice('');
    setErrorNotice('');
    try {
      const { profile, liveScope, publicOnly } = await resolveLiveExportScope();
      const visualOptions = buildVisualExportOptions(publicOnly);
      const realChapters = await loadRealProjectChapters(visualOptions);
      if (!realChapters.some((ch) => ch.body.trim().length > 0)) {
        setErrorNotice(t('imageStudio.workbench.publish.emptyChaptersError'));
        return;
      }

      const res = await visualStudioApi.exportVisualBundle({
        projectPath,
        title: bookTitle,
        format,
        bindings: buildExportBindings(publicOnly),
        chapters: realChapters,
        visualOptions,
        exportScope: liveScope,
        bookDistributionProfile: profile,
      } as ExportVisualBundleInput);
      if (!res.ok) {
        setErrorNotice(
          res.error ||
            t('imageStudio.workbench.publish.bundleExportFailed', {
              format: format.toUpperCase(),
            }),
        );
        return;
      }

      const payload = res.data as unknown as Record<string, unknown>;
      const outputPath =
        typeof payload.outputPath === 'string' && payload.outputPath.trim()
          ? payload.outputPath.trim()
          : null;
      const binaryBytes =
        coerceBinaryPayload(payload.buffer) ??
        coerceBinaryPayload(payload.bufferBase64) ??
        coerceBinaryPayload(payload.bytesBase64);
      const htmlText =
        typeof res.data.html === 'string' && res.data.html.trim().length > 0 ? res.data.html : null;
      const plainText =
        typeof res.data.text === 'string' && res.data.text.trim().length > 0 ? res.data.text : null;

      if (outputPath) {
        setResultNotice(
          t('imageStudio.workbench.publish.exportedToPath', {
            path: outputPath,
            count: res.data.embeddedAssetCount,
          }),
        );
        return;
      }

      if (format === 'pdf' && htmlText) {
        const asyncBridge = getAsyncShellBridge();
        if (typeof asyncBridge?.fs?.exportManuscriptPdf === 'function') {
          const targetFileName = res.data.suggestedFileName.endsWith('.pdf')
            ? res.data.suggestedFileName
            : `${res.data.suggestedFileName}.pdf`;
          const pdfRes = await asyncBridge.fs.exportManuscriptPdf({
            suggestedFileName: targetFileName,
            locale: resolvedLocale,
            title: bookTitle,
            html: htmlText,
          });
          if (pdfRes?.cancelled) {
            return;
          }
          if (!pdfRes?.ok) {
            setErrorNotice(pdfRes?.error || t('imageStudio.workbench.publish.pdfWriteFailed'));
            return;
          }
          setResultNotice(
            t('imageStudio.workbench.publish.exportedToPath', {
              path: pdfRes.outputPath || targetFileName,
              count: res.data.embeddedAssetCount,
            }),
          );
          return;
        }
        const htmlFileName =
          res.data.suggestedFileName.replace(/\.pdf$/i, '.html') || `${bookTitle}.html`;
        const downloaded = triggerBlobDownload(
          new Blob([htmlText], { type: 'text/html; charset=utf-8' }),
          htmlFileName,
        );
        if (!downloaded) {
          setErrorNotice(t('imageStudio.workbench.publish.downloadUnsupported'));
          return;
        }
        setResultNotice(
          t('imageStudio.workbench.publish.downloadedPrintableHtml', {
            file: htmlFileName,
            count: res.data.embeddedAssetCount,
          }),
        );
        return;
      }

      if (binaryBytes) {
        const mimeType =
          res.data.mimeType ||
          (format === 'epub3' ? 'application/epub+zip' : 'application/octet-stream');
        const downloaded = triggerBlobDownload(
          new Blob([binaryBytes], { type: mimeType }),
          res.data.suggestedFileName,
        );
        if (!downloaded) {
          setErrorNotice(t('imageStudio.workbench.publish.downloadUnsupported'));
          return;
        }
        setResultNotice(
          t('imageStudio.workbench.publish.downloadedBinary', {
            file: res.data.suggestedFileName,
            bytes: binaryBytes.byteLength,
            count: res.data.embeddedAssetCount,
          }),
        );
        return;
      }

      if (htmlText || plainText) {
        const textBody = htmlText ?? plainText ?? '';
        const mimeType = htmlText
          ? 'text/html; charset=utf-8'
          : res.data.mimeType || 'text/plain; charset=utf-8';
        const downloaded = triggerBlobDownload(
          new Blob([textBody], { type: mimeType }),
          res.data.suggestedFileName,
        );
        if (!downloaded) {
          setErrorNotice(t('imageStudio.workbench.publish.downloadUnsupported'));
          return;
        }
        setResultNotice(
          t('imageStudio.workbench.publish.downloadedText', {
            file: res.data.suggestedFileName,
            count: res.data.embeddedAssetCount,
          }),
        );
        return;
      }

      setErrorNotice(t('imageStudio.workbench.publish.noExportPayloadError'));
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExportPoster = async () => {
    setBusy(true);
    setResultNotice('');
    setErrorNotice('');
    try {
      const { liveScope, publicOnly } = await resolveLiveExportScope();
      const rawCards =
        creativeFields &&
        typeof creativeFields === 'object' &&
        Array.isArray((creativeFields as { asset_cards?: unknown }).asset_cards)
          ? (creativeFields as { asset_cards: Record<string, unknown>[] }).asset_cards
          : [];
      const characterCards = rawCards.filter(
        (c) => c && typeof c === 'object' && String(c.type ?? '').toLowerCase() === 'character',
      );
      const isPublicPoster = publicOnly || metadataPolicy === 'wipe_all_for_public_release';
      const assetById = new Map(activeAssets.map((a) => [a.assetId, a]));
      const avatarUseBySubject = new Map<string, VisualAssetRecord>();
      for (const u of studioUses ?? []) {
        if (u.target.kind === 'character-avatar' || u.target.kind === 'character-portrait') {
          const found = assetById.get(u.assetId);
          if (
            found &&
            (!publicOnly || found.rail !== 'adult_only') &&
            (!isPublicPoster || found.blurOverride !== 'force_blur')
          ) {
            avatarUseBySubject.set(u.target.subjectId, found);
          }
        }
      }
      const nodes = characterCards.map((card, idx) => {
        const id = String(card.id ?? card.name ?? `char-${idx + 1}`).trim();
        const label = String(card.name ?? id).trim();
        const bound = avatarUseBySubject.get(id);
        const relPath = bound ? toProjectRelativeVisualPath(projectPath, bound.relativePath) : null;
        return {
          id,
          assetCardId: id,
          label,
          type: 'character' as const,
          aliases: Array.isArray(card.aliases)
            ? card.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
            : [],
          status: 'available' as const,
          locked: false,
          qualificationKey: `card:${id}`,
          ...(bound && relPath
            ? {
                avatar: {
                  assetId: bound.assetId,
                  version: 1,
                  useRevision: 1,
                  relativePath: relPath,
                  sha256: bound.sha256,
                },
              }
            : {}),
        };
      });
      const slots = nodes.map((n) => ({
        subjectId: n.assetCardId,
        label: n.label,
        assetId: n.avatar?.assetId ?? null,
        relativePath: n.avatar?.relativePath ?? null,
        sha256: n.avatar?.sha256 ?? null,
        avatarMode: n.avatar?.relativePath ? ('authored' as const) : ('text_only' as const),
      }));
      const context = {
        projectId,
        mode: 'authored' as const,
        horizonRef: 'latest',
        storyTimeRef: `chapters:${novelChapters?.length ?? 0}`,
        povRef: 'omniscient',
        sourceRevision: 'author',
        projectionRevision: 'author',
        semanticRevision: 1,
      };
      const res = await visualStudioApi.publishExportPoster({
        projectId,
        projectPath,
        bookTitle,
        exportScope: liveScope,
        nodes,
        slots,
        context,
        spec: {
          posterKind: 'character_graph',
          format: 'png',
          width: 1920,
          height: 1080,
          includeAvatars: true,
          includeFactionEmblems: true,
          includeDualTrackLegend: false,
          metadataPolicy,
          publicOnlyRedaction: publicOnly,
        },
      });
      if (!res.ok) {
        setErrorNotice(res.error || t('imageStudio.workbench.publish.posterExportFailed'));
        return;
      }
      const payload = res.data as unknown as Record<string, unknown>;
      const outputPath =
        typeof payload.outputPath === 'string' && payload.outputPath.trim()
          ? payload.outputPath.trim()
          : null;
      setResultNotice(
        outputPath
          ? t('imageStudio.workbench.publish.posterExportedPath', {
              path: outputPath,
              redacted: res.data.redactedSecretCount,
            })
          : t('imageStudio.workbench.publish.posterGeneratedPack', {
              packId: res.data.packId,
              redacted: res.data.redactedSecretCount,
            }),
      );
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vs-stack" data-testid="vs-publish-bundle-workspace">
      <div className="vs-surface-card">
        <div className="vs-section-head">
          <h2 className="vs-section-title">{t('imageStudio.workbench.publish.title')}</h2>
        </div>

        {preflightError && (
          <AlertBanner intent="error" data-testid="vs-publish-preflight-error">
            {preflightError}
          </AlertBanner>
        )}
        {errorNotice && (
          <AlertBanner intent="error" data-testid="vs-publish-error-notice">
            {errorNotice}
          </AlertBanner>
        )}
        {resultNotice && (
          <AlertBanner intent="success" data-testid="vs-publish-result-notice">
            {resultNotice}
          </AlertBanner>
        )}

        <div className="vs-split-grid vs-split-grid--equal">
          <div className="vs-surface-subtle">
            {effectiveProfile === 'dual_track_hybrid' && (
              <Field
                label={t('writingRulesStudio.export.dualTrackTitle')}
                data-testid="vs-publish-dual-track-guard"
              >
                <RadioGroup
                  value={dualTrackScope}
                  onChange={(_, d) => setDualTrackScope(d.value as DualTrackExportScope)}
                >
                  <Radio
                    value="public_only"
                    data-testid="vs-publish-scope-public-only"
                    label={t('writingRulesStudio.export.scopePublicOnly')}
                  />
                  <Radio
                    value="full_archive"
                    data-testid="vs-publish-scope-full-archive"
                    label={t('writingRulesStudio.export.scopeFullArchive')}
                  />
                </RadioGroup>
              </Field>
            )}
            {effectiveProfile === 'adult_native_r18' && (
              <Badge
                size="small"
                appearance="tint"
                color="informative"
                data-testid="vs-publish-r18-native-badge"
              >
                {t('writingRulesStudio.export.r18NativeBadge', {
                  count: novelChapters?.length ?? 0,
                })}
              </Badge>
            )}
            <Field label={t('imageStudio.workbench.publish.metadataPolicyTitle')}>
              <RadioGroup
                value={metadataPolicy}
                data-testid="vs-metadata-policy-radio"
                onChange={(_, data) => {
                  if (
                    data.value === 'wipe_all_for_public_release' ||
                    data.value === 'restore_original_for_archive'
                  ) {
                    setMetadataPolicy(data.value);
                  }
                }}
              >
                <Radio
                  value="wipe_all_for_public_release"
                  label={t('imageStudio.workbench.publish.policyWipe')}
                />
                <Radio
                  value="restore_original_for_archive"
                  label={t('imageStudio.workbench.publish.policyRestore')}
                />
              </RadioGroup>
            </Field>

            {metadataPolicy === 'wipe_all_for_public_release' && (
              <Checkbox
                checked={writeNullComment}
                label={t('imageStudio.workbench.publish.writeNullComment')}
                onChange={(_, data) => setWriteNullComment(data.checked === true)}
              />
            )}

            <div className="vs-row">
              <Checkbox
                checked={includeDate}
                label={t('imageStudio.workbench.publish.includeDate')}
                onChange={(_, data) => setIncludeDate(data.checked === true)}
              />
              <Checkbox
                checked={includeSequence}
                label={t('imageStudio.workbench.publish.includeSequence')}
                onChange={(_, data) => setIncludeSequence(data.checked === true)}
              />
            </div>

            <div className="vs-row">
              <Field label={t('imageStudio.workbench.publish.outputDir')}>
                <Input value={outputDir} onChange={(_, data) => setOutputDir(data.value)} />
              </Field>
              <Field label={t('inspector.script.format')}>
                <Select
                  size="small"
                  value={outputFormat}
                  data-testid="vs-publish-output-format-select"
                  onChange={(_, data) => {
                    if (data.value === 'png' || data.value === 'jpeg' || data.value === 'webp')
                      setOutputFormat(data.value);
                  }}
                >
                  <option value="png">PNG</option>
                  <option value="jpeg">JPEG</option>
                  <option value="webp">WebP</option>
                </Select>
              </Field>
              {readyUpscalers.length > 0 && (
                <Field label={t('assets.originUpscaled')}>
                  <Select
                    size="small"
                    value={selectedUpscaler}
                    data-testid="vs-publish-upscaler-select"
                    onChange={(_, data) => {
                      if (
                        data.value === '' ||
                        data.value === 'realesrgan_ncnn_vulkan' ||
                        data.value === 'waifu2x_caffe'
                      ) {
                        setSelectedUpscaler(data.value);
                      }
                    }}
                  >
                    <option value="">{t('settings.material_none')}</option>
                    {readyUpscalers.map((tool) => (
                      <option key={tool.toolId} value={tool.toolId}>
                        {tool.meta.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>

            <p className="vs-muted">{`${t('imageStudio.workbench.publish.renamePreview')}: ${previewFileName}`}</p>

            <PublishOptionalUpscalersSection
              upscalers={upscalers}
              readyUpscalers={readyUpscalers}
              busy={busy}
              onResultNotice={setResultNotice}
              onErrorNotice={setErrorNotice}
              t={t}
            />

            <Button
              appearance={isReadOnly ? 'secondary' : 'primary'}
              size="small"
              disabled={busy || isReadOnly}
              disabledFocusable={isReadOnly}
              data-testid="vs-run-publish-pipeline-btn"
              onClick={() => void handleRunPublish()}
            >
              {t('imageStudio.workbench.publish.runPublishPipeline')}
            </Button>
          </div>

          <div className="vs-surface-subtle">
            <div className="vs-row-between">
              <strong className="vs-capsule-label">
                {t('imageStudio.workbench.publish.preflightTitle')}
              </strong>
              <Button
                size="small"
                appearance="secondary"
                disabled={preflightLoading}
                data-testid="vs-export-preflight-btn"
                onClick={() => void handleRunPreflight()}
              >
                {t('imageStudio.workbench.publish.runPreflight')}
              </Button>
            </div>

            {preflightReport && (
              <div className="vs-stack-sm" data-testid="vs-export-preflight-report">
                <div className="vs-row">
                  <span
                    className={
                      preflightReport.readyToExport
                        ? 'vs-pill vs-pill--pass'
                        : 'vs-pill vs-pill--safe-area'
                    }
                    data-testid="vs-preflight-status-badge"
                  >
                    {preflightReport.readyToExport
                      ? t('imageStudio.workbench.publish.preflightPass')
                      : t('imageStudio.workbench.publish.preflightNeedsAttention')}
                  </span>
                  <span className="vs-pill">
                    {t('imageStudio.workbench.publish.preflightIllustrationsCount', {
                      count:
                        preflightReport.chapterIllustrationCount +
                        preflightReport.sceneIllustrationCount,
                    })}
                  </span>
                  <span className="vs-pill">
                    {t('imageStudio.workbench.publish.preflightIssuesCount', {
                      count: preflightReport.issues.length,
                    })}
                  </span>
                </div>
                {preflightReport.issues.slice(0, 4).map((issue, idx) => {
                  const issueKey = `export.visual.issues.${issue.code}`;
                  const localized = t(issueKey);
                  const issueText = localized !== issueKey ? localized : issue.messageZh; // i18n-guard-allow: fallback when key absent
                  return (
                    <p key={`${issue.code}-${idx}`} className="vs-muted">{`• ${issueText}`}</p>
                  );
                })}
              </div>
            )}

            <strong className="vs-capsule-label">
              {t('imageStudio.workbench.publish.bundleTitle')}
            </strong>
            <div className="vs-row">
              <Button
                size="small"
                appearance={isReadOnly ? 'secondary' : 'primary'}
                disabled={busy || isReadOnly}
                disabledFocusable={isReadOnly}
                data-testid="vs-export-epub-btn"
                onClick={() => void handleExportBundle('epub3')}
              >
                {t('imageStudio.workbench.publish.exportEpubBundle')}
              </Button>
              <Button
                size="small"
                appearance="secondary"
                disabled={busy}
                data-testid="vs-export-pdf-btn"
                onClick={() => void handleExportBundle('pdf')}
              >
                {t('imageStudio.workbench.publish.exportPdfBundle')}
              </Button>
              <Button
                size="small"
                appearance="secondary"
                disabled={busy}
                data-testid="vs-export-poster-btn"
                onClick={() => void handleExportPoster()}
              >
                {t('imageStudio.workbench.publish.exportPoster')}
              </Button>
            </div>
          </div>
        </div>
        <p className="vs-muted vs-publish-footnote">
          {t('imageStudio.workbench.publish.hardlinkNotice')}
        </p>
      </div>
    </div>
  );
}
