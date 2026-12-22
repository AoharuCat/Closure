import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { AssetCard } from '@closure/shared-contracts';
import { Button, controlSize, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { useFirstOpenMount } from '../../shared/hooks/useDialogExitLifecycle';
import { toRenamableEntityKind } from './helpers';
import type { RenameEntityCandidate } from './SafeEntityRenameModal';

const LazySafeEntityRenameModal = lazy(() => import('./SafeEntityRenameModal'));

export interface SettingCocreationRenameSlotProps {
  activeCard?: AssetCard | null;
  readOnly?: boolean;
  onCompleted?: () => void;
}

export function SettingCocreationRenameSlot({
  activeCard = null,
  readOnly = false,
  onCompleted,
}: SettingCocreationRenameSlotProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const projectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const { t } = useI18n(resolvedLocale);
  const [open, setOpen] = useState(false);
  const modalMounted = useFirstOpenMount(open);
  const prevProjectKeyRef = useRef<string | null>(canonicalProjectKey(projectPath));

  // Auto-close project-scoped rename modal when leaving or switching directly from Project A -> Project B (design-system §19.3).
  useEffect(() => {
    const nextKey = canonicalProjectKey(projectPath);
    if (!nextKey || nextKey !== prevProjectKeyRef.current) {
      prevProjectKeyRef.current = nextKey;
      setOpen(false);
    }
  }, [projectPath]);

  const initialEntity = useMemo<RenameEntityCandidate | null>(() => {
    if (!activeCard?.id || !activeCard?.name) return null;
    return {
      id: activeCard.id,
      name: activeCard.name,
      kind: toRenamableEntityKind(activeCard.type),
    };
  }, [activeCard]);

  if (!projectPath) return null;

  return (
    <>
      <Tooltip label={t('cocreation.entry.safeRenameTooltip')}>
        <Button
          size={controlSize.compact}
          appearance="secondary"
          disabled={readOnly}
          icon={<FluentIcon name="edit" />}
          data-testid="setting-safe-entity-rename-btn"
          onClick={() => setOpen(true)}
        >
          {t('cocreation.entry.safeRename')}
        </Button>
      </Tooltip>
      <Suspense fallback={null}>
        {modalMounted && (
          <LazySafeEntityRenameModal
            open={open}
            onClose={() => setOpen(false)}
            projectPath={projectPath}
            initialEntity={initialEntity}
            readOnly={readOnly}
            onCompleted={onCompleted}
          />
        )}
      </Suspense>
    </>
  );
}

export default SettingCocreationRenameSlot;
