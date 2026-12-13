import { useSyncExternalStore } from 'react';
import type { Camera2 } from '@closure/shared-contracts/atlas';

export type CameraUpdater = Camera2 | ((prev: Camera2) => Camera2);

export interface AtlasCameraStore {
  get(): Camera2;
  set(next: CameraUpdater): void;
  subscribe(listener: () => void): () => void;
}

/**
 * Lightweight external camera store localized to the Atlas canvas and tiny zoom/rotation readouts.
 * Prevents 60-120Hz pan/wheel camera updates from triggering React re-renders of the 5,000-line AtlasEditor tree.
 */
export function createAtlasCameraStore(initial: Camera2): AtlasCameraStore {
  let current: Camera2 = initial;
  const listeners = new Set<() => void>();

  return {
    get: () => current,
    set(next) {
      const resolved = typeof next === 'function' ? next(current) : next;
      if (
        resolved.x === current.x &&
        resolved.y === current.y &&
        resolved.zoom === current.zoom &&
        resolved.rotation === current.rotation
      ) {
        return;
      }
      current = resolved;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Subscribes only to rounded zoom% and rotation degrees.
 * Pure pan gestures (x, y changes) never re-render zoom/rotation toolbar inputs or footer labels.
 */
export function useAtlasCameraZoomRotation(store: AtlasCameraStore): {
  zoomPercent: number;
  rotationDegrees: number;
} {
  const key = useSyncExternalStore(
    store.subscribe,
    () => {
      const c = store.get();
      return `${Math.round(c.zoom * 100)}:${Math.round((c.rotation * 180) / Math.PI)}`;
    },
    () => {
      const c = store.get();
      return `${Math.round(c.zoom * 100)}:${Math.round((c.rotation * 180) / Math.PI)}`;
    },
  );
  const [zoomStr, rotStr] = key.split(':');
  return {
    zoomPercent: Number(zoomStr) || 100,
    rotationDegrees: Number(rotStr) || 0,
  };
}
