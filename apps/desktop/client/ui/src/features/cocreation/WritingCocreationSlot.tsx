import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Button,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../shared/components/fluent';
import { hasWorldContinuityBridge } from '../../shared/api/cocreationKernel';
import { showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { useCocreationModalStore } from './cocreationModalStore';
import { DrawVariantsModalHost } from './DrawVariantsModalHost';

const LazyChapterSwipeSwitcher = lazy(() => import('../writing/ChapterSwipeSwitcher'));
const LazyChapterProvenanceLockControl = lazy(
  () => import('../writing/ChapterProvenanceLockControl'),
);
const LazyStyleLearningDrawer = lazy(() => import('./StyleLearningDrawer'));
const LazyRecallPreviewDrawer = lazy(() => import('./RecallPreviewDrawer'));
const LazyContextDeliveryDrawer = lazy(() => import('./ContextDeliveryDrawer'));
const LazyForeshadowFooterBar = lazy(() => import('./ForeshadowFooterBar'));
const LazyForeshadowGanttDrawer = lazy(() => import('./ForeshadowGanttChart'));
const LazyMacroReviewDrawer = lazy(async () => {
  const mod = await import('../macro-review/MacroReviewCenter');
  return { default: mod.MacroReviewDrawer };
});

export type WritingCocreationSurface =
  'none' | 'style' | 'recall' | 'delivery' | 'gantt' | 'retro' | 'draw';

let activeSurface: Exclude<WritingCocreationSurface, 'draw'> = 'none';
let activeSurfaceProjectKey: string | null = null;
let foreshadowRefreshTick = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function clearWritingNonDrawSurface(): void {
  if (activeSurface !== 'none' || activeSurfaceProjectKey !== null) {
    activeSurface = 'none';
    activeSurfaceProjectKey = null;
    notify();
  }
}

export function openWritingCocreationSurface(
  surface: WritingCocreationSurface,
  ownerProjectKey?: string | null,
): void {
  if (surface === 'draw') {
    clearWritingNonDrawSurface();
    useCocreationModalStore.getState().openDrawModal({ mode: 'chapter', ownerProjectKey });
    return;
  }
  useCocreationModalStore.getState().closeDrawModal();
  const nextOwner =
    surface === 'none'
      ? null
      : ownerProjectKey !== undefined
        ? ownerProjectKey
        : canonicalProjectKey(useAppStore.getState().currentProject?.path);
  if (activeSurface === surface && activeSurfaceProjectKey === nextOwner) return;
  activeSurface = surface;
  activeSurfaceProjectKey = nextOwner;
  notify();
}

export function bumpWritingForeshadowRefresh(): void {
  foreshadowRefreshTick += 1;
  notify();
}

export interface WritingCocreationToolbarSlotProps {
  chapterId?: string;
  chapterTitle?: string;
  chapterOrder: number;
  chapterContentFile?: string;
  manuscriptPath?: string | null;
  manuscriptText?: string;
}

export function WritingCocreationToolbarSlot({
  chapterId,
  chapterTitle,
  chapterOrder,
  chapterContentFile,
  manuscriptPath,
  manuscriptText,
}: WritingCocreationToolbarSlotProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const currentProject = useAppStore((s) => s.currentProject);
  const projectPath = currentProject?.path ?? '';
  const projectId = currentProject?.projectId ?? undefined;
  const agentSessionId = useAppStore((s) => s.agentSessionId ?? '');
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const { t } = useI18n(resolvedLocale);
  const drawOpen = useCocreationModalStore((s) => s.open);
  const swipeRefreshTick = useCocreationModalStore((s) => s.swipeRefreshTick);
  const surface = useSyncExternalStore(
    subscribe,
    () => activeSurface,
    () => 'none',
  );
  const prevProjectKeyRef = useRef<string | null>(canonicalProjectKey(projectPath));

  // Auto-close project-scoped overlays when leaving or switching directly from Project A -> Project B (design-system §19.3).
  useEffect(() => {
    const nextKey = canonicalProjectKey(projectPath);
    const switchedProject = !nextKey || nextKey !== prevProjectKeyRef.current;
    const staleOwner =
      activeSurface !== 'none' &&
      activeSurfaceProjectKey !== null &&
      activeSurfaceProjectKey !== nextKey;
    prevProjectKeyRef.current = nextKey;
    if ((switchedProject || staleOwner) && activeSurface !== 'none') {
      openWritingCocreationSurface('none');
    } else if (switchedProject) {
      useCocreationModalStore.getState().closeDrawModal();
    } else {
      useCocreationModalStore.getState().syncProjectKey(nextKey);
    }
  }, [projectPath]);

  useEffect(() => {
    if (drawOpen) clearWritingNonDrawSurface();
  }, [drawOpen]);

  const handleClose = useCallback(() => openWritingCocreationSurface('none'), []);
  const defaultChapterPrompt = chapterTitle
    ? t('cocreation.draw.defaultChapterPrompt', { title: chapterTitle })
    : '';

  const handleOpenDraw = useCallback(() => {
    void useCocreationModalStore
      .getState()
      .openDrawModalAfterFlush({
        mode: 'chapter',
        projectPath,
        targetChapterId: chapterId,
        targetRelativePath: chapterContentFile,
        manuscriptPath,
        baselineText: manuscriptText,
        initialPrompt: defaultChapterPrompt,
      })
      .then((ok) => {
        if (!ok) {
          showAppToast({ level: 'error', message: t('cocreation.common.actionFailed') });
          return;
        }
        clearWritingNonDrawSurface();
      });
  }, [
    chapterContentFile,
    chapterId,
    defaultChapterPrompt,
    manuscriptPath,
    manuscriptText,
    projectPath,
    t,
  ]);

  const handleSwitched = useCallback(
    (writtenRelPath?: string) => {
      useCocreationModalStore.getState().notifyDrawCommitted(writtenRelPath, projectPath);
    },
    [projectPath],
  );

  if (!projectPath) return null;

  return (
    <>
      {chapterId ? (
        <Suspense fallback={null}>
          <LazyChapterSwipeSwitcher
            projectPath={projectPath}
            chapterId={chapterId}
            manuscriptPath={manuscriptPath}
            readOnly={isSandboxShowcase}
            refreshTick={swipeRefreshTick}
            onSwitched={handleSwitched}
          />
          <LazyChapterProvenanceLockControl
            projectPath={projectPath}
            chapterId={chapterId}
            manuscriptPath={manuscriptPath}
            manuscriptText={manuscriptText}
            readOnly={isSandboxShowcase}
          />
        </Suspense>
      ) : null}

      <Menu positioning="below-end">
        <MenuTrigger disableButtonEnhancement>
          <Button
            appearance={surface !== 'none' || drawOpen ? 'primary' : 'subtle'}
            size="small"
            icon={<FluentIcon name="sparkle" width={14} height={14} />}
            aria-label={t('cocreation.entry.writingMenu')}
            title={t('cocreation.entry.writingMenuTooltip')}
            data-testid="writing-cocreation-menu-btn"
          >
            <span className="writing-viewbar-btn-label">{t('cocreation.entry.writingMenu')}</span>
          </Button>
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem
              icon={<FluentIcon name="sparkle" />}
              data-testid="writing-cocreation-open-style"
              onClick={() => openWritingCocreationSurface('style')}
            >
              {t('cocreation.entry.styleLearning')}
            </MenuItem>
            <MenuItem
              icon={<FluentIcon name="search" />}
              data-testid="writing-cocreation-open-recall"
              onClick={() => openWritingCocreationSurface('recall')}
            >
              {t('cocreation.entry.recallPreview')}
            </MenuItem>
            <MenuItem
              icon={<FluentIcon name="eye" />}
              data-testid="writing-cocreation-open-delivery"
              onClick={() => openWritingCocreationSurface('delivery')}
            >
              {t('cocreation.entry.contextDelivery')}
            </MenuItem>
            <MenuDivider />
            <MenuItem
              icon={<FluentIcon name="pin" />}
              data-testid="writing-cocreation-open-gantt"
              onClick={() => openWritingCocreationSurface('gantt')}
            >
              {t('cocreation.entry.foreshadowGantt')}
            </MenuItem>
            <MenuItem
              icon={<FluentIcon name="book" />}
              data-testid="writing-cocreation-open-retro"
              onClick={() => openWritingCocreationSurface('retro')}
            >
              {t('cocreation.entry.macroReview')}
            </MenuItem>
            <MenuItem
              icon={<FluentIcon name="sparkle" />}
              data-testid="writing-cocreation-open-lint"
              onClick={() => {
                handleClose();
                useAppStore.getState().openBottomPanelTab('lint');
              }}
            >
              {t('bottomPanel.lint')}
            </MenuItem>
            <MenuDivider />
            <MenuItem
              icon={<FluentIcon name="grid" />}
              data-testid="writing-cocreation-open-draw"
              onClick={handleOpenDraw}
            >
              {t('cocreation.entry.drawMode')}
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>

      <Suspense fallback={null}>
        {surface === 'style' && (
          <LazyStyleLearningDrawer
            open
            onClose={handleClose}
            projectPath={projectPath}
            chapterId={chapterId ?? null}
            chapterTitle={chapterTitle}
          />
        )}
        {surface === 'recall' && (
          <LazyRecallPreviewDrawer
            open
            onClose={handleClose}
            projectPath={projectPath}
            projectId={projectId}
            currentChapterId={chapterId ?? null}
            currentChapterOrder={Math.max(0, chapterOrder - 1)}
          />
        )}
        {surface === 'delivery' && (
          <LazyContextDeliveryDrawer
            open
            onClose={handleClose}
            projectPath={projectPath}
            sessionId={agentSessionId}
          />
        )}
        {surface === 'gantt' && (
          <LazyForeshadowGanttDrawer
            open
            onClose={handleClose}
            projectPath={projectPath}
            projectId={projectId}
            currentChapterId={chapterId ?? null}
            currentChapterOrder={Math.max(1, chapterOrder)}
            onMutated={bumpWritingForeshadowRefresh}
          />
        )}
        {surface === 'retro' && (
          <LazyMacroReviewDrawer
            open
            onClose={handleClose}
            projectPath={projectPath}
            projectId={projectId}
            currentChapterId={chapterId ?? null}
            readOnly={isSandboxShowcase}
          />
        )}
      </Suspense>
      <DrawVariantsModalHost
        projectPath={projectPath}
        chapterId={chapterId}
        chapterContentFile={chapterContentFile}
        baselineText={manuscriptText}
        defaultPrompt={defaultChapterPrompt}
      />
    </>
  );
}

export interface WritingCocreationFooterSlotProps {
  chapterId?: string;
  chapterOrder: number;
}

export function WritingCocreationFooterSlot({
  chapterId,
  chapterOrder,
}: WritingCocreationFooterSlotProps) {
  const projectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const projectId = useAppStore((s) => s.currentProject?.projectId ?? undefined);
  const refreshTick = useSyncExternalStore(
    subscribe,
    () => foreshadowRefreshTick,
    () => 0,
  );
  const [bridgeActive] = useState(() => hasWorldContinuityBridge());

  if (!projectPath || !bridgeActive) return null;

  return (
    <Suspense fallback={null}>
      <LazyForeshadowFooterBar
        projectPath={projectPath}
        projectId={projectId}
        currentChapterId={chapterId ?? null}
        currentChapterOrder={Math.max(1, chapterOrder)}
        refreshTick={refreshTick}
        onOpenGantt={() => openWritingCocreationSurface('gantt')}
      />
    </Suspense>
  );
}
