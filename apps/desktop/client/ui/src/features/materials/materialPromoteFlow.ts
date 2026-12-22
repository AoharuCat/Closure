import type { MaterialSummary } from '@closure/shared-contracts';
import { promoteMaterialToGlobal } from '../../shared/api/materials';
import { useConfirmStore } from '../../shared/store/confirmStore';

export type PromoteGlobalTranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export interface RunMaterialPromoteToGlobalParams {
  row: MaterialSummary;
  projectPath?: string;
  projectId?: string;
  onBusyChange: (materialId: string | null) => void;
  onRefresh: () => void;
  showToast: (message: string, level: 'success' | 'warning' | 'error' | 'info') => void;
  t: PromoteGlobalTranslateFn;
}

export async function runMaterialPromoteToGlobal({
  row,
  projectPath,
  projectId,
  onBusyChange,
  onRefresh,
  showToast,
  t,
}: RunMaterialPromoteToGlobalParams): Promise<void> {
  if (row.scope !== 'project') return;

  const confirmed = await useConfirmStore.getState().requestConfirm({
    title: t('materials.promoteGlobal.confirmTitle'),
    message: t('materials.promoteGlobal.confirmMessage', { name: row.name }),
    confirmLabel: t('materials.promoteGlobal.confirmLabel'),
  });
  if (!confirmed) return;

  onBusyChange(row.materialId);
  try {
    const result = await promoteMaterialToGlobal({
      materialId: row.materialId,
      ...(projectPath ? { projectPath } : {}),
      ...(projectId ? { projectId } : {}),
    });
    if (result.ok) {
      showToast(t('materials.promoteGlobal.succeeded', { name: row.name }), 'success');
      onRefresh();
      return;
    }
    if (result.error === 'global-library-uninitialized') {
      showToast(t('materials.promoteGlobal.libraryUninitialized'), 'warning');
      return;
    }
    if (result.error === 'pipeline-inflight') {
      showToast(t('materials.promoteGlobal.pipelineInflight'), 'warning');
      return;
    }
    showToast(
      t('materials.promoteGlobal.failed', { message: result.message ?? result.error }),
      'error',
    );
  } catch (err) {
    showToast(
      t('materials.promoteGlobal.failed', {
        message: err instanceof Error ? err.message : String(err),
      }),
      'error',
    );
  } finally {
    onBusyChange(null);
  }
}
