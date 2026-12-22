import { lazy, Suspense, useCallback, useEffect, useId, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import {
  canonicalProjectPath,
  normalizeRelativePathForCompare,
} from '../../shared/store/canonicalProjectPath';
import { useCocreationModalStore } from './cocreationModalStore';
import { resolveChapterContentFile } from './helpers';

const LazyDrawVariantsModal = lazy(() => import('./DrawVariantsModal'));

export function resolveOpenChapterDrawTarget(projectPath?: string | null) {
  const { openFiles, activeFilePath, novelChapters } = useAppStore.getState();
  if (!projectPath || openFiles.length === 0 || novelChapters.length === 0) return null;
  const normProject = canonicalProjectPath(projectPath);
  const ordered = activeFilePath
    ? [
        ...openFiles.filter((f) => f.path === activeFilePath),
        ...openFiles.filter((f) => f.path !== activeFilePath),
      ]
    : openFiles;
  for (const tab of ordered) {
    if (tab.unloaded || typeof tab.content !== 'string') continue;
    const normTab = canonicalProjectPath(tab.path);
    for (const ch of novelChapters) {
      const rel = resolveChapterContentFile(ch)?.replace(/^\/+/, '');
      if (!rel) continue;
      const normRel = normalizeRelativePathForCompare(rel, { basePath: projectPath });
      if (
        normTab === canonicalProjectPath(`${normProject}/${rel}`) ||
        normTab.endsWith(`/${normRel}`)
      ) {
        return {
          targetChapterId: ch.id,
          targetRelativePath: rel,
          manuscriptPath: tab.path,
          baselineText: tab.content,
        };
      }
    }
  }
  return null;
}

export interface DrawVariantsModalHostProps {
  projectPath?: string;
  chapterId?: string;
  chapterContentFile?: string;
  baselineText?: string;
  defaultPrompt?: string;
}

export function DrawVariantsModalHost({
  projectPath,
  chapterId,
  chapterContentFile,
  baselineText,
  defaultPrompt,
}: DrawVariantsModalHostProps) {
  const openFiles = useAppStore((s) => s.openFiles);
  const activeFilePath = useAppStore((s) => s.activeFilePath);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const hostToken = useId();
  const drawState = useCocreationModalStore(
    useShallow((s) => ({
      open: s.open,
      mode: s.mode,
      projectPath: s.projectPath,
      targetChapterId: s.targetChapterId,
      targetRelativePath: s.targetRelativePath,
      baselineText: s.baselineText,
      initialPrompt: s.initialPrompt,
      openingReference: s.openingReference,
      ownerToken: s.ownerToken,
    })),
  );
  const isOwner = drawState.ownerToken === hostToken;

  useEffect(() => useCocreationModalStore.getState().claimHost(hostToken), [hostToken]);

  const effectiveProjectPath = drawState.projectPath ?? projectPath;
  const fallbackTarget = useMemo(() => {
    if (!drawState.open || !isOwner) return null;
    if (drawState.targetChapterId !== undefined || drawState.targetRelativePath !== undefined) {
      return null;
    }
    return resolveOpenChapterDrawTarget(effectiveProjectPath);
  }, [
    drawState.open,
    isOwner,
    drawState.targetChapterId,
    drawState.targetRelativePath,
    effectiveProjectPath,
    openFiles,
    activeFilePath,
    novelChapters,
  ]);

  const handleClose = useCallback(() => useCocreationModalStore.getState().closeDrawModal(), []);
  const handleCommitted = useCallback(
    (writtenRelPath?: string) => {
      useCocreationModalStore.getState().notifyDrawCommitted(writtenRelPath, effectiveProjectPath);
    },
    [effectiveProjectPath],
  );

  if (!drawState.open || !isOwner) return null;

  return (
    <Suspense fallback={null}>
      <LazyDrawVariantsModal
        open
        onClose={handleClose}
        projectPath={effectiveProjectPath}
        targetChapterId={drawState.targetChapterId ?? fallbackTarget?.targetChapterId ?? chapterId}
        targetRelativePath={
          drawState.targetRelativePath ?? fallbackTarget?.targetRelativePath ?? chapterContentFile
        }
        baselineText={drawState.baselineText ?? fallbackTarget?.baselineText ?? baselineText}
        initialPrompt={drawState.initialPrompt ?? defaultPrompt}
        openingReference={drawState.openingReference}
        initialMode={
          drawState.mode === 'opening'
            ? 'opening'
            : drawState.mode === 'scenario_pivot'
              ? 'scenario_pivot'
              : 'standard'
        }
        onCommitted={handleCommitted}
      />
    </Suspense>
  );
}
