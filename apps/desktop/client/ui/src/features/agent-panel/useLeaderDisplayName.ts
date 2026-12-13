import { resolveEffectiveLeaderPersonaConfig } from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import {
  resolveLeaderPersonaDisplayName,
  type PersonaTranslateFn,
} from '../../shared/store/agentSettingsSlice';

/**
 * Resolves the active dual-name Leader persona display label (`可露希尔` or `可露希尔 · <人设短名>`)
 * from the global persona plus any active per-project override.
 */
export function useLeaderDisplayName(t: PersonaTranslateFn): string {
  const { projectPath, globalLeaderPersona, projectLeaderPersonaByPath } = useAppStore(
    useShallow((s) => ({
      projectPath: s.currentProject?.path,
      globalLeaderPersona: s.globalLeaderPersona,
      projectLeaderPersonaByPath: s.projectLeaderPersonaByPath,
    })),
  );

  const normKey = projectPath ? normalizeProjectPathForCompare(projectPath) : null;
  const projectOverride = normKey ? projectLeaderPersonaByPath?.[normKey] : undefined;
  const effectivePersona =
    projectOverride && globalLeaderPersona
      ? resolveEffectiveLeaderPersonaConfig(globalLeaderPersona, projectOverride)
      : globalLeaderPersona;

  return resolveLeaderPersonaDisplayName(effectivePersona, t);
}
