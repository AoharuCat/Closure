import { lazy, Suspense, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { FluentIcon, MenuDivider, MenuItem } from '../../shared/components/fluent';
import {
  hasSafeRenameAndUndoBridge,
  type ExecuteTurnReverseUndoIpcResult,
  type TurnWriteEntryDto,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { useCocreationModalStore } from './cocreationModalStore';
import { DrawVariantsModalHost } from './DrawVariantsModalHost';

const LazyFinalContextInspectorModal = lazy(() => import('./FinalContextInspectorModal'));
const LazyTurnReverseUndoAction = lazy(() => import('./TurnReverseUndoAction'));

export type AgentCocreationModalKind = 'none' | 'inspector' | 'draw';

let activeAgentModal: Exclude<AgentCocreationModalKind, 'draw'> = 'none';
let activeAgentModalProjectKey: string | null = null;
const modalListeners = new Set<() => void>();

function notifyAgentModal(): void {
  for (const listener of modalListeners) listener();
}

function subscribeAgentModal(listener: () => void): () => void {
  modalListeners.add(listener);
  return () => modalListeners.delete(listener);
}

export function openAgentCocreationModal(
  kind: AgentCocreationModalKind,
  ownerProjectKey?: string | null,
): void {
  if (kind === 'draw') {
    if (activeAgentModal !== 'none' || activeAgentModalProjectKey !== null) {
      activeAgentModal = 'none';
      activeAgentModalProjectKey = null;
      notifyAgentModal();
    }
    useCocreationModalStore.getState().openDrawModal({ mode: 'chapter', ownerProjectKey });
    return;
  }
  useCocreationModalStore.getState().closeDrawModal();
  const nextOwner =
    kind === 'none'
      ? null
      : ownerProjectKey !== undefined
        ? ownerProjectKey
        : canonicalProjectKey(useAppStore.getState().currentProject?.path);
  if (activeAgentModal === kind && activeAgentModalProjectKey === nextOwner) return;
  activeAgentModal = kind;
  activeAgentModalProjectKey = nextOwner;
  notifyAgentModal();
}

export function AgentCocreationMenuItems({ disabled }: { disabled?: boolean }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(resolvedLocale);
  return (
    <>
      <MenuDivider />
      <MenuItem
        icon={<FluentIcon name="code" />}
        disabled={disabled}
        data-testid="agent-cocreation-open-inspector"
        onClick={() => openAgentCocreationModal('inspector')}
      >
        {t('cocreation.entry.finalContextInspector')}
      </MenuItem>
      <MenuItem
        icon={<FluentIcon name="grid" />}
        disabled={disabled}
        data-testid="agent-cocreation-open-draw"
        onClick={() => openAgentCocreationModal('draw')}
      >
        {t('cocreation.entry.drawMode')}
      </MenuItem>
    </>
  );
}

export function AgentCocreationOverlays({
  projectPath,
  sessionId,
}: {
  projectPath?: string;
  sessionId?: string | null;
}) {
  const modal = useSyncExternalStore(
    subscribeAgentModal,
    () => activeAgentModal,
    () => 'none',
  );
  const prevProjectKeyRef = useRef<string | null>(canonicalProjectKey(projectPath));

  // Auto-close project-scoped modals when leaving or switching directly from Project A -> Project B (design-system §19.3).
  useEffect(() => {
    const nextKey = canonicalProjectKey(projectPath);
    const switchedProject = !nextKey || nextKey !== prevProjectKeyRef.current;
    const staleOwner =
      activeAgentModal !== 'none' &&
      activeAgentModalProjectKey !== null &&
      activeAgentModalProjectKey !== nextKey;
    prevProjectKeyRef.current = nextKey;
    if ((switchedProject || staleOwner) && activeAgentModal !== 'none') {
      openAgentCocreationModal('none');
    } else if (switchedProject) {
      useCocreationModalStore.getState().closeDrawModal();
    } else {
      useCocreationModalStore.getState().syncProjectKey(nextKey);
    }
  }, [projectPath]);

  const handleClose = useCallback(() => openAgentCocreationModal('none'), []);

  return (
    <>
      <Suspense fallback={null}>
        {modal === 'inspector' && (
          <LazyFinalContextInspectorModal
            open
            onClose={handleClose}
            projectPath={projectPath}
            sessionId={sessionId ?? undefined}
          />
        )}
      </Suspense>
      <DrawVariantsModalHost projectPath={projectPath} />
    </>
  );
}

export function AgentInputCocreationSlot(_props: {
  projectPath?: string;
  sessionId?: string | null;
  running: boolean;
  readOnly?: boolean;
}) {
  return null;
}

export function AgentMessageUndoSlot({
  sessionId,
  turnId,
  disabled,
  initialEntries,
  onUndone,
}: {
  sessionId?: string;
  turnId?: string;
  disabled?: boolean;
  initialEntries?: readonly TurnWriteEntryDto[];
  onUndone?: (result: ExecuteTurnReverseUndoIpcResult) => void;
}) {
  const projectPath = useAppStore((s) => s.currentProject?.path ?? '');
  if (!projectPath || !turnId || disabled || !hasSafeRenameAndUndoBridge()) return null;
  return (
    <Suspense fallback={null}>
      <LazyTurnReverseUndoAction
        projectPath={projectPath}
        sessionId={sessionId}
        turnId={turnId}
        disabled={disabled}
        initialEntries={initialEntries}
        onUndone={onUndone}
      />
    </Suspense>
  );
}
