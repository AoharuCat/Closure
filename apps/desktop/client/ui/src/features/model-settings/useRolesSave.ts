import { useCallback } from 'react';
import type { ModelConfig } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  validateDecisionRoutingDraft,
  validateEnhancedGenerationDraft,
  type RolesT,
} from './rolesModel';

export type RolesSave = (next: ModelConfig, prev: ModelConfig) => Promise<boolean>;

/**
 * 「模型分工」页的即时保存（W9 design §14.3）：每次保存都 await；失败时 toast「保存失败，
 * 已恢复」并把 store 里的配置回滚到保存前。
 *
 * store 的 setModelConfig 是乐观写（先 set 再 IPC，失败不回滚，签名不改），回滚由本页负责：
 * 只有 store 当前仍是这次写入的对象时才回滚——期间若已有更新的写入（它基于本次乐观态组装、
 * 包含本次改动），就不覆盖它。返回是否保存成功，供调用方决定后续动作（如视觉探针）。
 */
export function useRolesSave(
  t: RolesT,
  setModelConfig: (config: ModelConfig) => Promise<void>,
): RolesSave {
  const showToast = useToastStore((s) => s.showToast);
  return useCallback(
    async (next, prev) => {
      const validation = validateEnhancedGenerationDraft(next, next.enhancedGeneration);
      if (!validation.ok) {
        showToast(t('modelRoles.enhancedGenerationInvalid'), 'error');
        return false;
      }
      const routingValidation = validateDecisionRoutingDraft(next, next.decisionRouting);
      if (!routingValidation.ok) {
        showToast(t('modelRoles.decisionRoutingInvalid'), 'error');
        return false;
      }
      try {
        await setModelConfig(next);
        return true;
      } catch {
        if (useAppStore.getState().modelConfig === next) {
          useAppStore.setState({ modelConfig: prev });
        }
        showToast(t('modelRoles.saveFailedRestored'), 'error');
        return false;
      }
    },
    [setModelConfig, showToast, t],
  );
}
