import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DeepReadingDocCandidate,
  MaterialSummary,
  MaterialsImportResult,
} from '@closure/shared-contracts';
import { listReadingDocs } from '../../../shared/api/deepInquiryApi';
import {
  hasPickImportFilesBridge,
  importMaterials,
  pickMaterialImportFiles,
  readMaterialImportBuffers,
  type MaterialsImportRequestInput,
} from '../../../shared/api/materials';
import { useAppStore } from '../../../shared/store/appStore';
import { sameProjectPath } from '../../../shared/store/projectRunBusy';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../tour/sandboxGuard';

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

function stripExt(name: string): string {
  return name.replace(/\.[^./\\]+$/, '');
}

function mapMaterialToReadingDoc(mat: MaterialSummary): DeepReadingDocCandidate {
  return {
    docId: mat.materialId,
    title: mat.name,
    relPath: mat.sourcePath ?? mat.name,
    source: 'project_material',
    pageCount: 0,
    hasPhysicalPages: false,
    materialId: mat.materialId,
  };
}

export function matchImportedDocIds(
  docs: readonly DeepReadingDocCandidate[],
  result: Extract<MaterialsImportResult, { ok: true }>,
): string[] {
  const matched = new Set<string>();
  for (const item of result.imported) {
    const normRel = item.relPath.replace(/\\/g, '/');
    const normRelWithMat = normRel.startsWith('materials/') ? normRel : `materials/${normRel}`;
    const normRelStem = stripExt(normRel).toLowerCase();
    const normRelWithMatStem = stripExt(normRelWithMat).toLowerCase();
    const itemNameLow = item.name.trim().toLowerCase();
    const itemStemLow = stripExt(item.name).trim().toLowerCase();
    const found = docs.find((d) => {
      if (
        item.materialId &&
        (d.materialId === item.materialId ||
          d.docId === item.materialId ||
          d.docId === `mat:${item.materialId}`)
      ) {
        return true;
      }
      const dRel = d.relPath.replace(/\\/g, '/');
      const dRelLow = dRel.toLowerCase();
      if (
        dRelLow === normRel.toLowerCase() ||
        dRelLow === normRelWithMat.toLowerCase() ||
        stripExt(dRel).toLowerCase() === normRelStem ||
        stripExt(dRel).toLowerCase() === normRelWithMatStem
      ) {
        return true;
      }
      const dIdLow = d.docId.toLowerCase();
      if (
        dIdLow === `mat:${normRelStem}` ||
        dIdLow === `mat:${stripExt(item.name).toLowerCase()}`
      ) {
        return true;
      }
      const dTitleLow = d.title.trim().toLowerCase();
      const dTitleStem = stripExt(d.title).trim().toLowerCase();
      return dTitleLow === itemNameLow || dTitleLow === itemStemLow || dTitleStem === itemStemLow;
    });
    if (found) matched.add(found.docId);
  }
  return Array.from(matched);
}

interface ProjectScopeSnap {
  epoch: number;
  projectPath: string;
  projectId?: string;
}

export interface UseDeepReadDocsAndImportOptions {
  projectPath: string | null;
  currentProject: unknown;
  resolvedLocale: string;
  materials: readonly MaterialSummary[];
  loadMaterialsList: (force?: boolean) => Promise<void>;
  onAutoSelectDocs: (docIds: string[]) => void;
  t: TranslateFn;
}

export function useDeepReadDocsAndImport({
  projectPath,
  currentProject,
  resolvedLocale,
  materials,
  loadMaterialsList,
  onAutoSelectDocs,
  t,
}: UseDeepReadDocsAndImportOptions) {
  const [listedDocs, setListedDocs] = useState<DeepReadingDocCandidate[] | null>(null);
  const [docsLoading, setDocsLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const docsReqSeqRef = useRef(0);
  const projectEpochRef = useRef(0);

  const captureScope = useCallback((): ProjectScopeSnap | null => {
    const cur = useAppStore.getState().currentProject;
    if (!cur?.path) return null;
    return { epoch: projectEpochRef.current, projectPath: cur.path, projectId: cur.projectId };
  }, []);

  const isSameScope = useCallback((snap: ProjectScopeSnap): boolean => {
    const cur = useAppStore.getState().currentProject;
    return (
      snap.epoch === projectEpochRef.current &&
      sameProjectPath(cur?.path, snap.projectPath) &&
      (cur?.projectId ?? undefined) === snap.projectId
    );
  }, []);

  const refreshReadingDocs = useCallback(
    async (snap?: ProjectScopeSnap): Promise<DeepReadingDocCandidate[]> => {
      const targetPath = snap?.projectPath ?? projectPath;
      if (!targetPath) {
        setListedDocs(null);
        setDocsLoading(false);
        return [];
      }
      const seq = ++docsReqSeqRef.current;
      const originEpoch = snap?.epoch ?? projectEpochRef.current;
      setDocsLoading(true);
      try {
        const res = await listReadingDocs({ projectPath: targetPath });
        if (seq !== docsReqSeqRef.current || originEpoch !== projectEpochRef.current) return [];
        if (snap && !isSameScope(snap)) return [];
        if (res.ok) {
          setListedDocs(res.docs);
          return res.docs;
        }
        setListedDocs(res.error === 'desktop listReadingDocs bridge unavailable' ? null : []);
        return [];
      } catch {
        if (seq === docsReqSeqRef.current && originEpoch === projectEpochRef.current) {
          setListedDocs(null);
        }
        return [];
      } finally {
        if (seq === docsReqSeqRef.current && originEpoch === projectEpochRef.current) {
          setDocsLoading(false);
        }
      }
    },
    [projectPath, isSameScope],
  );

  const projectId = (currentProject as { projectId?: string } | null)?.projectId;
  useEffect(() => {
    projectEpochRef.current += 1;
    docsReqSeqRef.current += 1;
    setImportError(null);
    setImporting(false);
    setListedDocs(null);
    if (!projectPath) {
      setDocsLoading(false);
      return;
    }
    const snap = captureScope();
    if (snap) void refreshReadingDocs(snap);
    else setDocsLoading(false);
  }, [projectPath, projectId, captureScope, refreshReadingDocs]);

  const readingDocs = useMemo<DeepReadingDocCandidate[]>(
    () => (listedDocs !== null ? listedDocs : materials.map(mapMaterialToReadingDoc)),
    [listedDocs, materials],
  );

  const executeProjectImport = async (
    snap: ProjectScopeSnap,
    input: Omit<MaterialsImportRequestInput, 'scope'>,
    unreadableCount = 0,
  ) => {
    setImporting(true);
    setImportError(unreadableCount > 0 ? t('materials.toast.pathUnavailable') : null);
    try {
      const result = await importMaterials({
        scope: 'project',
        ...(snap.projectId ? { projectId: snap.projectId } : {}),
        projectPath: snap.projectPath,
        ...input,
      });
      if (!isSameScope(snap)) return;
      if (!result.ok) {
        setImportError(
          t('deepCreative.v2.readWorkspace.importFailed', {
            message: result.message ?? result.error,
          }),
        );
        return;
      }
      const rejectedNames = [
        ...result.rejected.map((r) => r.name),
        ...result.failed.map((f) => f.name),
      ];
      if (rejectedNames.length > 0) {
        setImportError(
          t('deepCreative.v2.readWorkspace.importPartialWarning', {
            count: rejectedNames.length,
            names: rejectedNames.join(', '),
          }),
        );
      } else if (unreadableCount > 0) {
        setImportError(t('materials.toast.pathUnavailable'));
      }
      await loadMaterialsList(true).catch(() => {});
      if (!isSameScope(snap)) return;
      const freshDocs = await refreshReadingDocs(snap);
      if (!isSameScope(snap)) return;
      const autoIds = matchImportedDocIds(freshDocs, result);
      if (autoIds.length > 0) onAutoSelectDocs(autoIds);
    } catch (err) {
      if (isSameScope(snap)) {
        setImportError(
          t('deepCreative.v2.readWorkspace.importFailed', {
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    } finally {
      if (isSameScope(snap)) setImporting(false);
    }
  };

  const handlePickFiles = async (): Promise<boolean> => {
    if (isSandboxShowcaseMeta(currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return true;
    }
    const snap = captureScope();
    if (!snap || importing) return true;
    if (!hasPickImportFilesBridge()) return false;
    try {
      const picked = await pickMaterialImportFiles('project');
      if (!isSameScope(snap) || picked.length === 0) return true;
      const grantIds = picked
        .map((item) => item.grantId || item.filePath)
        .filter((id) => id.length > 0);
      if (grantIds.length === 0) return true;
      await executeProjectImport(snap, { absolutePaths: grantIds });
    } catch (err) {
      if (isSameScope(snap)) {
        setImportError(
          t('deepCreative.v2.readWorkspace.importFailed', {
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
    return true;
  };

  const handleDropFiles = async (files: readonly File[]) => {
    if (isSandboxShowcaseMeta(currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const snap = captureScope();
    if (!snap || importing || files.length === 0) return;
    const { buffers, unreadableCount } = await readMaterialImportBuffers(files, 'project');
    if (!isSameScope(snap)) return;
    if (buffers.length === 0) {
      if (unreadableCount > 0) setImportError(t('materials.toast.pathUnavailable'));
      return;
    }
    await executeProjectImport(snap, { buffers }, unreadableCount);
  };

  return { readingDocs, docsLoading, importing, importError, handlePickFiles, handleDropFiles };
}
