import {
  setAgentSessionBehaviorMode,
  setAgentSessionCreationMode,
  setAgentSessionMode,
  setAgentSessionParticipationGear,
} from '../../api/agent';
import { rememberSessionMode, type AgentRunState } from '../agentEvents';
import { storage } from '../storage';
import { sameProjectPath } from '../projectRunBusy';
import {
  AGENT_BEHAVIOR_KEY,
  AGENT_CREATION_KEY,
  AGENT_GEAR_CATEGORIES_KEY,
  AGENT_GEAR_KEY,
  AGENT_MODE_KEY,
  AGENT_TRUST_KEY,
  applyDefaultWorkbenchModePref,
  extractWorldConstitutionPatchData,
  gearOptionsIfChanged,
} from '../agentSessionHelpers';
import type { AgentSessionCoordinator, AgentSessionDeps, AgentSessionSlice } from './types';

export function createModeSwitchActions(
  coord: AgentSessionCoordinator,
): Pick<
  AgentSessionSlice,
  | 'defaultWorkbenchMode'
  | 'setDefaultWorkbenchMode'
  | 'recordWorkbenchModeChoice'
  | 'agentMode'
  | 'setAgentMode'
  | 'agentBehaviorMode'
  | 'agentCreationMode'
  | 'setAgentBehaviorMode'
  | 'setAgentCreationMode'
  | 'agentParticipationGear'
  | 'agentBalancedAskCategories'
  | 'agentTrustAdjudication'
  | 'setAgentParticipationGear'
  | 'setAgentRunState'
  | 'clearAgentRunState'
  | 'applyGenreContractToolMetadata'
> {
  const { set, get, initial } = coord;

  return {
    defaultWorkbenchMode: initial.initialDefaultWorkbenchMode,
    setDefaultWorkbenchMode: (pref) => {
      const { normalized, syncMode } = applyDefaultWorkbenchModePref(pref, get());
      if (syncMode) {
        coord.confirmedMode = syncMode;
        coord.confirmedModeSessionId = null;
        set({ defaultWorkbenchMode: normalized, agentMode: syncMode });
        return;
      }
      set({ defaultWorkbenchMode: normalized });
    },
    recordWorkbenchModeChoice: (mode, sessionId) => {
      storage.set(AGENT_MODE_KEY, mode);
      coord.confirmedMode = mode;
      coord.confirmedModeSessionId = sessionId ?? null;
      if (sessionId) rememberSessionMode(sessionId, mode);
      if (!sessionId || get().agentSessionId === sessionId) set({ agentMode: mode });
    },
    agentMode: initial.initialMode,
    setAgentMode: (mode) => {
      const state = get();
      if (state.activeSessionRunning && !state.agentSessionId) return;
      storage.set(AGENT_MODE_KEY, mode);
      set({ agentMode: mode });
      const sessionId = state.agentSessionId;
      if (!sessionId) {
        coord.confirmedMode = mode;
        coord.confirmedModeSessionId = null;
        return;
      }
      if (coord.confirmedModeSessionId !== sessionId) {
        coord.confirmedMode = state.agentMode;
        coord.confirmedModeSessionId = sessionId;
      }
      const token = ++coord.modeSwitchToken;
      const epoch = coord.projectEpoch;
      const projectPath = state.currentProject?.path;
      coord.modeSwitchQueue = coord.modeSwitchQueue.then(async () => {
        if (!coord.isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
          return;
        try {
          const { ok } = await setAgentSessionMode(sessionId, projectPath, mode);
          if (!coord.isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
            return;
          if (ok) {
            coord.confirmedMode = mode;
          } else if (token === coord.modeSwitchToken) {
            storage.set(AGENT_MODE_KEY, coord.confirmedMode);
            set({ agentMode: coord.confirmedMode, agentError: 'agent.modeSwitchFailed' });
          }
        } catch {
          if (
            token === coord.modeSwitchToken &&
            coord.isCurrentProjectScope(epoch, projectPath) &&
            get().agentSessionId === sessionId
          ) {
            storage.set(AGENT_MODE_KEY, coord.confirmedMode);
            set({ agentMode: coord.confirmedMode, agentError: 'agent.modeSwitchFailed' });
          }
        }
      });
    },
    agentBehaviorMode: initial.initialBehavior,
    agentCreationMode: initial.initialCreation,
    setAgentBehaviorMode: (behaviorMode) => {
      const state = get();
      if (state.activeSessionRunning && !state.agentSessionId) return;
      storage.set(AGENT_BEHAVIOR_KEY, behaviorMode);
      set({ agentBehaviorMode: behaviorMode });
      const sessionId = state.agentSessionId;
      if (!sessionId) {
        coord.confirmedBehavior = behaviorMode;
        coord.confirmedBehaviorSessionId = null;
        return;
      }
      if (coord.confirmedBehaviorSessionId !== sessionId) {
        coord.confirmedBehavior = state.agentBehaviorMode;
        coord.confirmedBehaviorSessionId = sessionId;
      }
      const token = ++coord.behaviorSwitchToken;
      const epoch = coord.projectEpoch;
      const projectPath = state.currentProject?.path;
      coord.behaviorSwitchQueue = coord.behaviorSwitchQueue.then(async () => {
        if (!coord.isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
          return;
        try {
          const { ok } = await setAgentSessionBehaviorMode(sessionId, projectPath, behaviorMode);
          if (!coord.isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
            return;
          if (ok) {
            coord.confirmedBehavior = behaviorMode;
          } else if (token === coord.behaviorSwitchToken) {
            storage.set(AGENT_BEHAVIOR_KEY, coord.confirmedBehavior);
            set({
              agentBehaviorMode: coord.confirmedBehavior,
              agentError: 'agent.behaviorSwitchFailed',
            });
          }
        } catch {
          if (
            token === coord.behaviorSwitchToken &&
            coord.isCurrentProjectScope(epoch, projectPath) &&
            get().agentSessionId === sessionId
          ) {
            storage.set(AGENT_BEHAVIOR_KEY, coord.confirmedBehavior);
            set({
              agentBehaviorMode: coord.confirmedBehavior,
              agentError: 'agent.behaviorSwitchFailed',
            });
          }
        }
      });
    },
    setAgentCreationMode: (creationMode) => {
      const state = get();
      if (state.activeSessionRunning && !state.agentSessionId) return;
      storage.set(AGENT_CREATION_KEY, creationMode);
      set({ agentCreationMode: creationMode });
      const sessionId = state.agentSessionId;
      if (!sessionId) {
        coord.confirmedCreation = creationMode;
        coord.confirmedCreationSessionId = null;
        return;
      }
      if (coord.confirmedCreationSessionId !== sessionId) {
        coord.confirmedCreation = state.agentCreationMode;
        coord.confirmedCreationSessionId = sessionId;
      }
      const token = ++coord.creationSwitchToken;
      const epoch = coord.projectEpoch;
      const projectPath = state.currentProject?.path;
      void (async () => {
        if (!coord.isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
          return;
        try {
          const { ok } = await setAgentSessionCreationMode(sessionId, projectPath, creationMode);
          if (!coord.isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
            return;
          // Token guard on ok path too: this axis is not queue-serialized, so a stale ok
          // could overwrite confirmedCreation after a newer switch already confirmed.
          if (ok && token === coord.creationSwitchToken) {
            coord.confirmedCreation = creationMode;
          } else if (token === coord.creationSwitchToken) {
            storage.set(AGENT_CREATION_KEY, coord.confirmedCreation);
            set({
              agentCreationMode: coord.confirmedCreation,
              agentError: 'agent.creationModeSwitchFailed',
            });
          }
        } catch {
          if (
            token === coord.creationSwitchToken &&
            coord.isCurrentProjectScope(epoch, projectPath) &&
            get().agentSessionId === sessionId
          ) {
            storage.set(AGENT_CREATION_KEY, coord.confirmedCreation);
            set({
              agentCreationMode: coord.confirmedCreation,
              agentError: 'agent.creationModeSwitchFailed',
            });
          }
        }
      })();
    },
    agentParticipationGear: initial.initialGear,
    agentBalancedAskCategories: initial.initialGearCategories,
    agentTrustAdjudication: initial.initialTrust,
    setAgentParticipationGear: (gear, options) => {
      const state = get();
      if (state.activeSessionRunning && !state.agentSessionId) return;
      const nextCategories = options?.balancedAskCategories ?? state.agentBalancedAskCategories;
      const nextTrust = options?.trustAdjudication ?? state.agentTrustAdjudication;
      storage.set(AGENT_GEAR_KEY, gear);
      storage.set(AGENT_GEAR_CATEGORIES_KEY, nextCategories);
      storage.set(AGENT_TRUST_KEY, nextTrust);
      set({
        agentParticipationGear: gear,
        agentBalancedAskCategories: nextCategories,
        agentTrustAdjudication: nextTrust,
      });
      const sessionId = state.agentSessionId;
      if (!sessionId) {
        coord.confirmedGear = gear;
        coord.confirmedGearCategories = nextCategories;
        coord.confirmedGearTrust = nextTrust;
        coord.confirmedGearSessionId = null;
        return;
      }
      if (coord.confirmedGearSessionId !== sessionId) {
        coord.confirmedGear = state.agentParticipationGear;
        coord.confirmedGearCategories = state.agentBalancedAskCategories;
        coord.confirmedGearTrust = state.agentTrustAdjudication;
        coord.confirmedGearSessionId = sessionId;
      }
      const token = ++coord.gearSwitchToken;
      const epoch = coord.projectEpoch;
      const projectPath = state.currentProject?.path;
      const ipcOptions = gearOptionsIfChanged(
        nextCategories,
        nextTrust,
        coord.gearOptionsExplicitSync,
      );
      const optionsNowDiffer = ipcOptions !== undefined;
      coord.gearSwitchQueue = coord.gearSwitchQueue.then(async () => {
        if (!coord.isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
          return;
        try {
          const { ok } = await setAgentSessionParticipationGear(
            sessionId,
            projectPath,
            gear,
            ipcOptions,
          );
          if (!coord.isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
            return;
          if (ok) {
            coord.confirmedGear = gear;
            coord.confirmedGearCategories = nextCategories;
            coord.confirmedGearTrust = nextTrust;
            if (optionsNowDiffer) coord.gearOptionsExplicitSync = true;
            if (
              coord.pendingGearOptionsRetry &&
              coord.pendingGearOptionsRetry.sessionId === sessionId
            ) {
              coord.pendingGearOptionsRetry = null;
            }
          } else if (token === coord.gearSwitchToken) {
            storage.set(AGENT_GEAR_KEY, coord.confirmedGear);
            storage.set(AGENT_GEAR_CATEGORIES_KEY, coord.confirmedGearCategories);
            storage.set(AGENT_TRUST_KEY, coord.confirmedGearTrust);
            set({
              agentParticipationGear: coord.confirmedGear,
              agentBalancedAskCategories: coord.confirmedGearCategories,
              agentTrustAdjudication: coord.confirmedGearTrust,
              agentError: 'agent.gearSwitchFailed',
            });
          }
        } catch {
          if (
            token === coord.gearSwitchToken &&
            coord.isCurrentProjectScope(epoch, projectPath) &&
            get().agentSessionId === sessionId
          ) {
            storage.set(AGENT_GEAR_KEY, coord.confirmedGear);
            storage.set(AGENT_GEAR_CATEGORIES_KEY, coord.confirmedGearCategories);
            storage.set(AGENT_TRUST_KEY, coord.confirmedGearTrust);
            set({
              agentParticipationGear: coord.confirmedGear,
              agentBalancedAskCategories: coord.confirmedGearCategories,
              agentTrustAdjudication: coord.confirmedGearTrust,
              agentError: 'agent.gearSwitchFailed',
            });
          }
        }
      });
    },
    setAgentRunState: (sessionId, patch) =>
      set((s) => {
        const prev = s.agentRunStates[sessionId];
        const next: AgentRunState = {
          sessionId,
          phase: patch.phase ?? prev?.phase ?? 'idle',
          projectPath: 'projectPath' in patch ? patch.projectPath : prev?.projectPath,
          activity: 'activity' in patch ? patch.activity : prev?.activity,
          sessionRole: 'sessionRole' in patch ? patch.sessionRole : prev?.sessionRole,
          updatedAt: Date.now(),
        };
        if (
          prev &&
          prev.phase === next.phase &&
          prev.activity === next.activity &&
          prev.projectPath === next.projectPath &&
          prev.sessionRole === next.sessionRole
        ) {
          return s;
        }
        return { agentRunStates: { ...s.agentRunStates, [sessionId]: next } };
      }),
    clearAgentRunState: (sessionId) =>
      set((s) => {
        if (!(sessionId in s.agentRunStates)) return s;
        const next = { ...s.agentRunStates };
        delete next[sessionId];
        return { agentRunStates: next };
      }),
    applyGenreContractToolMetadata: (metadata, projectPath) => {
      if (!metadata || typeof metadata !== 'object') return false;
      const meta = metadata as Record<string, unknown>;
      const wcpObj =
        meta.worldConstitutionPatch &&
        typeof meta.worldConstitutionPatch === 'object' &&
        !Array.isArray(meta.worldConstitutionPatch)
          ? (meta.worldConstitutionPatch as Record<string, unknown>)
          : null;
      const isApplied = meta.applied === true || wcpObj?.applied === true;
      if (!isApplied) return false;

      const currentProjectPath = (get() as AgentSessionDeps).currentProject?.path;
      if (projectPath && currentProjectPath && !sameProjectPath(currentProjectPath, projectPath)) {
        return false;
      }

      const creativeBriefPatch =
        meta.creative_brief &&
        typeof meta.creative_brief === 'object' &&
        !Array.isArray(meta.creative_brief)
          ? (meta.creative_brief as Record<string, unknown>)
          : null;
      const worldSettingPatch = extractWorldConstitutionPatchData(meta);
      if (!creativeBriefPatch && !worldSettingPatch) return false;

      set((state) => {
        const full = state as unknown as { creativeFields?: Record<string, unknown> };
        const prevFields = full.creativeFields ?? {};
        const nextFields: Record<string, unknown> = { ...prevFields };
        if (creativeBriefPatch) nextFields.creative_brief = creativeBriefPatch;
        if (worldSettingPatch) {
          const prevWorld =
            prevFields.world_setting &&
            typeof prevFields.world_setting === 'object' &&
            !Array.isArray(prevFields.world_setting)
              ? (prevFields.world_setting as Record<string, unknown>)
              : {};
          nextFields.world_setting = { ...prevWorld, ...worldSettingPatch };
        }
        return { creativeFields: nextFields } as unknown as Partial<AgentSessionSlice>;
      });
      return true;
    },
  };
}
