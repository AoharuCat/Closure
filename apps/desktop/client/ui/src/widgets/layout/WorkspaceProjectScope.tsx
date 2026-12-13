import { useEffect, useState, type ReactNode } from 'react';
import { ErrorBoundary } from '../../shared/components/ErrorBoundary';
import { PageSkeleton } from '../../shared/components/PageSkeleton';
import { useAppStore } from '../../shared/store/appStore';
import {
  associateWorkspaceProject,
  releaseScopeMountDeferred,
  retainScopeMount,
} from '../../shared/store/projectSubscription';

type Props = { projectPath: string | undefined; children: ReactNode };

export function WorkspaceProjectScope({ projectPath, children }: Props) {
  if (!projectPath) return children;
  return (
    <ErrorBoundary key={projectPath}>
      <AssociatedProject projectPath={projectPath}>{children}</AssociatedProject>
    </ErrorBoundary>
  );
}

function AssociatedProject({ projectPath, children }: Props & { projectPath: string }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    let cancelled = false;
    retainScopeMount(useAppStore, projectPath);
    void (async () => {
      try {
        await associateWorkspaceProject(useAppStore, projectPath);
        if (cancelled) return;
        // Mount <WorkspaceContent /> immediately once the lightweight project shell
        // association succeeds; resume Agent session history non-blockingly in background.
        setReady(true);
        void Promise.resolve(
          useAppStore.getState().resumeAgentAfterProjectAssociation(projectPath),
        ).catch(() => {
          // Agent session slice records its own error state when history fails.
        });
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err : new Error());
      }
    })();
    return () => {
      cancelled = true;
      releaseScopeMountDeferred(useAppStore, projectPath);
    };
  }, [projectPath]);

  if (error) throw error;
  return ready ? children : <PageSkeleton variant="page" />;
}
