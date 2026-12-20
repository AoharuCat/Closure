import { useCallback, useEffect, useState } from 'react';
import { parseChapterAuthorProvenance } from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod } from '../../shared/api/callDesktop';
import { FluentIcon, ToggleButton, Tooltip } from '../../shared/components/fluent';
import { showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { isChapterHumanLockedError } from '../../shared/store/chapterCasSaveHelper';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import { notifySandboxReadonly } from '../tour/sandboxGuard';

export interface ChapterProvenanceLockControlProps {
  projectPath: string;
  chapterId?: string;
  manuscriptPath?: string | null;
  manuscriptText?: string;
  readOnly?: boolean;
}

export function ChapterProvenanceLockControl({
  projectPath,
  chapterId,
  manuscriptPath,
  manuscriptText,
  readOnly = false,
}: ChapterProvenanceLockControlProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const openTab = useAppStore((s) =>
    manuscriptPath ? s.openFiles.find((f) => f.path === manuscriptPath) : undefined,
  );
  const applyTabProvenanceUpdate = useAppStore((s) => s.applyTabProvenanceUpdate);
  const setTabCasConflict = useAppStore((s) => s.setTabCasConflict);
  const { t } = useI18n(resolvedLocale);
  const [pending, setPending] = useState(false);
  const [overrideLocked, setOverrideLocked] = useState<boolean | null>(null);

  const effectiveContent = openTab?.content ?? manuscriptText ?? '';
  const derivedLocked = parseChapterAuthorProvenance(effectiveContent) === 'human_locked';
  const isLocked = overrideLocked ?? derivedLocked;

  useEffect(() => {
    setOverrideLocked(null);
  }, [projectPath, chapterId, manuscriptPath, effectiveContent]);

  const handleToggle = useCallback(async () => {
    if (pending) return;
    if (readOnly) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath || (!chapterId && !manuscriptPath)) return;
    if (!hasDesktopMethod('chapter', 'setProvenanceLock')) {
      showAppToast({ level: 'error', message: t('writing.provenance.unavailableToast') });
      return;
    }
    const nextLocked = !isLocked;
    setPending(true);
    try {
      flushPendingEditorContent();
      let latestTab = manuscriptPath
        ? useAppStore.getState().openFiles.find((f) => f.path === manuscriptPath)
        : undefined;
      if (
        nextLocked &&
        manuscriptPath &&
        latestTab &&
        latestTab.content !== latestTab.savedContent
      ) {
        const saved = await useAppStore.getState().saveFile(manuscriptPath);
        if (!saved) {
          showAppToast({ level: 'warning', message: t('writing.provenance.conflictToast') });
          return;
        }
        latestTab = useAppStore.getState().openFiles.find((f) => f.path === manuscriptPath);
      }
      const result = await callDesktop('chapter', 'setProvenanceLock', {
        projectPath,
        ...(chapterId ? { chapterId } : {}),
        ...(manuscriptPath ? { chapterPath: manuscriptPath } : {}),
        locked: nextLocked,
        ...(latestTab?.casContentHash ? { expectedContentHash: latestTab.casContentHash } : {}),
        ...(latestTab
          ? { casBaseContent: latestTab.casBaseContent ?? latestTab.savedContent }
          : manuscriptText !== undefined
            ? { casBaseContent: manuscriptText }
            : {}),
      });
      if (result.ok) {
        setOverrideLocked(result.locked);
        if (manuscriptPath && latestTab) {
          applyTabProvenanceUpdate(manuscriptPath, result.writtenContent, result.contentHash);
        }
        return;
      }
      if (manuscriptPath && latestTab) {
        setTabCasConflict(manuscriptPath, result);
      }
      showAppToast({ level: 'warning', message: t('writing.provenance.conflictToast') });
    } catch (err) {
      showAppToast({
        level: 'error',
        message: isChapterHumanLockedError(err)
          ? t('writing.provenance.lockedBlockedToast')
          : t('writing.provenance.toggleFailedToast'),
      });
    } finally {
      setPending(false);
    }
  }, [
    applyTabProvenanceUpdate,
    chapterId,
    isLocked,
    manuscriptPath,
    manuscriptText,
    pending,
    projectPath,
    readOnly,
    resolvedLocale,
    setTabCasConflict,
    t,
  ]);

  const tooltipLabel = isLocked
    ? t('writing.provenance.unlockTooltip')
    : t('writing.provenance.lockTooltip');

  return (
    <Tooltip label={tooltipLabel}>
      <ToggleButton
        size="small"
        appearance={isLocked ? 'secondary' : 'subtle'}
        checked={isLocked}
        disabled={pending}
        icon={<FluentIcon name="shield" filled={isLocked} width={14} height={14} />}
        aria-label={
          isLocked ? t('writing.provenance.lockedLabel') : t('writing.provenance.unlockActionAria')
        }
        data-testid="chapter-provenance-lock-btn"
        onClick={() => {
          void handleToggle();
        }}
      >
        {isLocked ? (
          <span className="writing-viewbar-btn-label">{t('writing.provenance.lockedLabel')}</span>
        ) : null}
      </ToggleButton>
    </Tooltip>
  );
}

export default ChapterProvenanceLockControl;
