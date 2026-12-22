import { useMountedOnce, useRetainedValue } from './useRetainedValue';

/**
 * Latch a boolean open flag so heavy lazy dialogs mount on first open and stay
 * mounted across closes, letting Fluent `<Dialog>` play its full exit transition.
 */
export const useFirstOpenMount = useMountedOnce;

/**
 * Retain the last non-nullish payload while a dialog/drawer closes so its title
 * and body do not flash empty during the exit transition.
 */
export function useRetainedOpenValue<T>(value: T | null | undefined): {
  open: boolean;
  value: T | null;
  mounted: boolean;
} {
  const open = value !== null && value !== undefined;
  const retained = useRetainedValue(value);
  const mounted = useMountedOnce(open);
  return { open, value: open ? value : retained, mounted };
}
