import { useEffect, useRef, useState } from 'react';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import type {
  AtlasEntryMatch,
  AtlasEntryResolution,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { WorldMapTarget } from '../../shared/store/panelsSlice';
import { Button, MessageBar, MessageBarBody } from '../../shared/components/fluent';
import type { AtlasMessages } from './messages';
import type { AtlasEditorPort } from './ports';

/** Entry resolution is a native locator, not a temporal or disclosure scope. */
export function AtlasEntryPanel({
  entry,
  workspace,
  port,
  disabled,
  messages: m,
  onFocus,
}: {
  entry: WorldMapTarget;
  workspace: AtlasWorkspace;
  port: AtlasEditorPort;
  disabled: boolean;
  messages: AtlasMessages;
  onFocus(match: AtlasEntryMatch): void;
}) {
  const [result, setResult] = useState<{
    requestId: number;
    revision: number;
    resolution?: AtlasEntryResolution;
    error?: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  const focus = useRef(onFocus);
  focus.current = onFocus;
  useEffect(() => {
    if (disabled || !port.resolveEntry) return;
    const abort = new AbortController();
    setResult(undefined);
    void port.resolveEntry(entry.target, abort.signal).then(
      (resolution) => {
        if (abort.signal.aborted) return;
        setResult({ requestId: entry.requestId, revision: workspace.revision, resolution });
        if (
          resolution.mapRevision === workspace.revision &&
          resolution.status === 'ready' &&
          resolution.matches.length === 1
        ) {
          focus.current(resolution.matches[0]!);
        }
      },
      () => {
        if (!abort.signal.aborted)
          setResult({ requestId: entry.requestId, revision: workspace.revision, error: true });
      },
    );
    return () => abort.abort();
  }, [entry, workspace.revision, port, disabled, retry]);
  if (disabled) return null;
  const current =
    result?.requestId === entry.requestId && result.revision === workspace.revision
      ? result
      : undefined;
  const resolution = current?.resolution;
  const stale = resolution && resolution.mapRevision !== workspace.revision;
  return (
    <MessageBar
      intent={current?.error || stale || resolution?.status === 'missing' ? 'warning' : 'info'}
      layout="multiline"
    >
      <MessageBarBody>
        {current?.error
          ? m.entry.error
          : stale
            ? m.entry.stale
            : resolution
              ? m.entry[resolution.status]
              : m.entry.loading}
        {(current?.error || stale) && (
          <Button size="small" onClick={() => setRetry((value) => value + 1)}>
            {m.retry}
          </Button>
        )}
        {!stale && resolution?.status === 'ambiguous' && (
          <div role="group" aria-label={m.entry.choose}>
            {resolution.matches.map((match) => (
              <Button key={match.featureId} onClick={() => focus.current(match)}>
                {m.entryMatchLabel(
                  workspace.maps[match.mapId]?.title ?? match.mapId,
                  workspace.objects[match.objectId]?.title ?? match.objectId,
                  match.floorId
                    ? (workspace.floors[match.floorId]?.title ?? match.floorId)
                    : undefined,
                )}
              </Button>
            ))}
          </div>
        )}
      </MessageBarBody>
    </MessageBar>
  );
}
