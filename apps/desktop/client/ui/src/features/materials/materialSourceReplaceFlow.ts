import type { MaterialSummary } from '@closure/shared-contracts';
import {
  hasPickImportFilesBridge,
  pickMaterialImportFiles,
  reingestMaterial,
} from '../../shared/api/materials';
import { useConfirmStore } from '../../shared/store/confirmStore';

export type ReplaceSourceTranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export interface RunMaterialSourceReplaceParams {
  row: MaterialSummary;
  onBusyChange: (materialId: string | null) => void;
  onRefresh: () => void;
  showToast: (message: string, level: 'success' | 'warning' | 'error' | 'info') => void;
  t: ReplaceSourceTranslateFn;
}

export async function runMaterialSourceReplace({
  row,
  onBusyChange,
  onRefresh,
  showToast,
  t,
}: RunMaterialSourceReplaceParams): Promise<void> {
  if (!hasPickImportFilesBridge()) {
    showToast(t('materials.replaceSource.pickerUnavailable'), 'warning');
    return;
  }

  const confirmed = await useConfirmStore.getState().requestConfirm({
    title: t('materials.replaceSource.confirmTitle'),
    message: t('materials.replaceSource.confirmMessage', { name: row.name }),
    confirmLabel: t('materials.replaceSource.confirmLabel'),
  });
  if (!confirmed) return;

  let picked;
  try {
    picked = await pickMaterialImportFiles(row.scope);
  } catch (err) {
    showToast(
      t('materials.replaceSource.failed', {
        message: err instanceof Error ? err.message : String(err),
      }),
      'error',
    );
    return;
  }

  const first = picked[0];
  if (!first) return;
  const grantToken = first.grantId || '';
  if (!grantToken) {
    showToast(t('materials.replaceSource.pickerUnavailable'), 'warning');
    return;
  }

  onBusyChange(row.materialId);
  try {
    const result = await reingestMaterial(row.materialId, { grantToken });
    if (result.ok) {
      showToast(t('materials.replaceSource.succeeded', { name: row.name }), 'success');
      onRefresh();
      return;
    }
    if (result.error === 'decon-inflight') {
      showToast(t('materials.replaceSource.deconInflight'), 'warning');
      return;
    }
    showToast(
      t('materials.replaceSource.failed', { message: result.message ?? result.error }),
      'error',
    );
  } catch (err) {
    showToast(
      t('materials.replaceSource.failed', {
        message: err instanceof Error ? err.message : String(err),
      }),
      'error',
    );
  } finally {
    onBusyChange(null);
  }
}
