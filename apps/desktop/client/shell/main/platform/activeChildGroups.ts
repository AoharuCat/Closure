import {
  createActiveChildGroupTracker,
  type ActiveChildGroupTracker,
} from '@closure/shared-contracts';

/**
 * Shared singleton tracking active detached child process groups across Electron main.
 * Used by Wave 2 shell modules and `MainShutdownCoordinator` for POSIX process-group cleanup.
 */
export const activeChildGroups: ActiveChildGroupTracker = createActiveChildGroupTracker();
