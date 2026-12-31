import { useEffect, useRef } from 'react';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { normalizePath } from '../../shared/utils/paths';

export interface UseChapterDerivationSyncOptions {
  projectPath: string | undefined;
  novelChapters: readonly NovelChapterMeta[];
  writingChapterId: string | null;
  manuscriptPath: string | null;
  manuscriptSavedContent: string | undefined;
  /** 仅在只读检视态跳过衍生状态刷新；从工作台返回稿件（savedReturn）仍正常刷新。 */
  inspection: boolean;
  loadChapterDerivationStatus: () => void | Promise<void>;
}

/**
 * 章节衍生状态（记忆/摘要待同步）统一刷新钩子：
 * 挂载 + 章列变化 + 切章 + 切项目 + 手工保存（同路径 savedContent 变化）+ chapter:changed 工具事件。
 */
export function useChapterDerivationSync({
  projectPath,
  novelChapters,
  writingChapterId,
  manuscriptPath,
  manuscriptSavedContent,
  inspection,
  loadChapterDerivationStatus,
}: UseChapterDerivationSyncOptions): void {
  useEffect(() => {
    if (projectPath === undefined || inspection) return;
    void loadChapterDerivationStatus();
  }, [projectPath, novelChapters, writingChapterId, loadChapterDerivationStatus, inspection]);

  const savedContentBaselineRef = useRef<{ path: string | null; savedContent: string | undefined }>(
    {
      path: null,
      savedContent: undefined,
    },
  );
  useEffect(() => {
    const prev = savedContentBaselineRef.current;
    savedContentBaselineRef.current = {
      path: manuscriptPath,
      savedContent: manuscriptSavedContent,
    };
    if (projectPath === undefined || inspection) return;
    if (
      manuscriptPath !== null &&
      prev.path === manuscriptPath &&
      prev.savedContent !== undefined &&
      manuscriptSavedContent !== undefined &&
      prev.savedContent !== manuscriptSavedContent
    ) {
      void loadChapterDerivationStatus();
    }
  }, [
    projectPath,
    manuscriptPath,
    manuscriptSavedContent,
    loadChapterDerivationStatus,
    inspection,
  ]);

  useEffect(() => {
    if (projectPath === undefined || inspection || typeof window === 'undefined') return;
    const expectedProj = normalizePath(projectPath);
    const onToolEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ type?: unknown; projectPath?: unknown }>).detail;
      if (!detail || detail.type !== 'chapter:changed') return;
      if (
        typeof detail.projectPath === 'string' &&
        normalizePath(detail.projectPath) !== expectedProj
      )
        return;
      void loadChapterDerivationStatus();
    };
    window.addEventListener('closure:tool-event', onToolEvent);
    return () => window.removeEventListener('closure:tool-event', onToolEvent);
  }, [projectPath, inspection, loadChapterDerivationStatus]);
}
