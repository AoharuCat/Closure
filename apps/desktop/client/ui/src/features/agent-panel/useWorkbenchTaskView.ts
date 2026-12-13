import { useEffect, useState } from 'react';
import type { WorkbenchTaskView } from '@closure/shared-contracts';
import { readWorkbenchTaskView } from '../../shared/api/workbench';

/** Bounded read projection; native records remain the only task/usage authority. */
export function useWorkbenchTaskView(
  projectPath: string,
  parentSessionId: string,
  sessionId: string | null,
  boundary: string,
  revision: number,
) {
  const key = JSON.stringify([projectPath, parentSessionId, sessionId]);
  const [read, setRead] = useState<{
    key: string;
    view?: WorkbenchTaskView;
    loading: boolean;
    failed: boolean;
  }>({ key: '', loading: false, failed: false });
  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    setRead((current) => ({
      key,
      view: current.key === key ? current.view : undefined,
      loading: true,
      failed: false,
    }));
    void readWorkbenchTaskView({ projectPath, parentSessionId, sessionId })
      .then((result) => {
        if (!disposed)
          setRead({
            key,
            ...(result.status === 'ok' ? { view: result.view } : {}),
            loading: false,
            failed: result.status !== 'ok',
          });
      })
      .catch(() => {
        if (!disposed) setRead({ key, loading: false, failed: true });
      });
    return () => {
      disposed = true;
    };
  }, [key, projectPath, parentSessionId, sessionId, boundary, revision]);
  return read.key === key
    ? read
    : { key, view: undefined, loading: Boolean(sessionId), failed: false };
}
