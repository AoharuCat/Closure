import { useRef } from 'react';

/**
 * Retain the last non-nullish value across transitions to `null`/`undefined`
 * so closing dialogs, drawers, or collapsible regions keep rendering their
 * previous title/body during exit animations instead of flashing empty.
 */
export function useRetainedValue<T>(value: T | null | undefined): T | null {
  const retainedRef = useRef<T | null>(value ?? null);
  if (value !== null && value !== undefined) {
    retainedRef.current = value;
    return value;
  }
  return retainedRef.current;
}

/**
 * Latch a boolean flag to `true` after its first truthy render so heavy
 * lazy subtrees avoid cold-mounting while closed yet stay mounted after the
 * first open for instant re-entry and smooth exit transitions.
 */
export function useMountedOnce(open: boolean): boolean {
  const mountedRef = useRef(open);
  if (open && !mountedRef.current) {
    mountedRef.current = true;
  }
  return mountedRef.current;
}
