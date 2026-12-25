import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ResearchManagedToolActionInput,
  ResearchManagedToolsSnapshot,
} from '@closure/shared-contracts';
import { getDesktopBridge, getDesktopNamespace } from '../../shared/api/callDesktop';

const managedToolsSnapshotCache = new WeakMap<object, ResearchManagedToolsSnapshot>();

function getManagedToolsCacheOwner(): object | null {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge !== 'object') return null;
  return typeof bridge.research?.getResearchManagedToolsStatus === 'function' ? bridge : null;
}

export function createFallbackManagedToolsSnapshot(): ResearchManagedToolsSnapshot {
  return {
    asrMode: 'api',
    whisperModelReady: false,
    tools: {
      browser: {
        id: 'browser',
        state: 'missing',
        source: 'none',
        canDownload: false,
        installGuideUrl: 'https://www.microsoft.com/edge',
      },
      ffmpeg: {
        id: 'ffmpeg',
        state: 'missing',
        source: 'none',
        canDownload: true,
        installCommand: 'winget install Gyan.FFmpeg',
      },
      ytDlp: {
        id: 'ytDlp',
        state: 'missing',
        source: 'none',
        canDownload: true,
        installCommand: 'winget install yt-dlp.yt-dlp',
      },
      whisper: {
        id: 'whisper',
        state: 'missing',
        source: 'none',
        canDownload: true,
        installCommand: 'winget install ggml-org.whisper.cpp',
      },
    },
  };
}

export async function fetchManagedToolsSnapshot(): Promise<ResearchManagedToolsSnapshot> {
  const fn = getDesktopNamespace('research')?.getResearchManagedToolsStatus;
  if (typeof fn !== 'function') {
    return createFallbackManagedToolsSnapshot();
  }
  const owner = getManagedToolsCacheOwner();
  try {
    const next = await fn();
    if (owner) managedToolsSnapshotCache.set(owner, next);
    return next;
  } catch {
    return (
      (owner ? managedToolsSnapshotCache.get(owner) : undefined) ??
      createFallbackManagedToolsSnapshot()
    );
  }
}

export async function dispatchManagedToolAction(
  input: ResearchManagedToolActionInput,
  current: ResearchManagedToolsSnapshot,
): Promise<ResearchManagedToolsSnapshot> {
  const fn = getDesktopNamespace('research')?.runResearchManagedToolAction;
  if (typeof fn !== 'function') {
    if (input.action === 'set-asr-mode') {
      return { ...current, asrMode: input.asrMode };
    }
    return current;
  }
  const next = await fn(input);
  const owner = getManagedToolsCacheOwner();
  if (owner) {
    managedToolsSnapshotCache.set(owner, next);
  }
  return next;
}

export function subscribeManagedToolsProgress(
  onProgress: (snapshot: ResearchManagedToolsSnapshot) => void,
): () => void {
  const fn = getDesktopNamespace('research')?.onResearchManagedToolsProgress;
  if (typeof fn !== 'function') {
    return () => {};
  }
  try {
    return fn(onProgress);
  } catch {
    return () => {};
  }
}

export interface ManagedToolsController {
  snapshot: ResearchManagedToolsSnapshot;
  busyKey: string | null;
  runAction: (input: ResearchManagedToolActionInput) => Promise<void>;
}

export function useManagedToolsController(enabled = true): ManagedToolsController {
  const [snapshot, setSnapshot] = useState<ResearchManagedToolsSnapshot>(() => {
    const owner = getManagedToolsCacheOwner();
    if (owner) {
      const cached = managedToolsSnapshotCache.get(owner);
      if (cached) return cached;
    }
    return createFallbackManagedToolsSnapshot();
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  useEffect(() => {
    mountedRef.current = true;
    if (!enabled) {
      return () => {
        mountedRef.current = false;
      };
    }
    void fetchManagedToolsSnapshot().then((next) => {
      if (mountedRef.current) {
        setSnapshot(next);
      }
    });
    const unsubscribe = subscribeManagedToolsProgress((next) => {
      const owner = getManagedToolsCacheOwner();
      if (owner) {
        managedToolsSnapshotCache.set(owner, next);
      }
      if (mountedRef.current) {
        setSnapshot(next);
      }
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, [enabled]);

  const runAction = useCallback(async (input: ResearchManagedToolActionInput) => {
    const key = 'toolId' in input ? `${input.action}:${input.toolId}` : input.action;
    setBusyKey(key);
    try {
      const next = await dispatchManagedToolAction(input, snapshotRef.current);
      if (mountedRef.current) {
        setSnapshot(next);
      }
    } catch {
      // Tool-level failure details are surfaced via snapshot.tools[id].errorMessage.
    } finally {
      if (mountedRef.current) {
        setBusyKey((prev) => (prev === key ? null : prev));
      }
    }
  }, []);

  return { snapshot, busyKey, runAction };
}
