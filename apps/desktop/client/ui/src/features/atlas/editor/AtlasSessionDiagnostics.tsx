import {
  Button,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Spinner,
} from '../../../shared/components/fluent';
import { PanelError } from '../../../shared/components/panel';
import { Collapsible } from '../../../shared/components/Collapsible';
import { FadeRise } from '../../../shared/components/motion';
import type { AtlasWorkspace, Geometry2 } from '@closure/shared-contracts/atlas';
import { ownValue } from '@closure/shared-contracts/atlas';
import { geometryDeltas } from '../editorModel';
import type { AtlasMessages } from '../messages';
import type { useAtlasSession } from '../useAtlasSession';
import { pretty } from './atlasEditorTypes';

export interface AtlasSessionDiagnosticsProps {
  session: ReturnType<typeof useAtlasSession>;
  workspace: AtlasWorkspace;
  previews: Record<string, Geometry2>;
  geometryStale: boolean;
  candidateStale: boolean;
  blocked: boolean;
  retryBlocked: boolean;
  hasAdoptGenerationPort: boolean;
  onRebaseGeometry: () => void;
  m: AtlasMessages;
}

export function AtlasSessionDiagnostics({
  session,
  workspace,
  previews,
  geometryStale,
  candidateStale,
  blocked,
  retryBlocked,
  hasAdoptGenerationPort,
  onRebaseGeometry,
  m,
}: AtlasSessionDiagnosticsProps) {
  return (
    <>
      {session.recovery && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <strong>
              {session.recovery.kind === 'not-found' ? m.originalNotFound : m.outcomeUnknown}
            </strong>
            {session.recovery.reason && <p>{session.recovery.reason}</p>}
            {session.managedImagePending &&
              session.recovery.kind === 'not-found' &&
              !session.canReplayManagedImage && <p>{m.files.retryUnavailable}</p>}
            {session.canAbandonManagedImage && (
              <>
                <p>{m.files.abandonHint}</p>
                <Button disabled={retryBlocked} onClick={() => session.abandonManagedImage()}>
                  {m.files.abandonPending}
                </Button>
              </>
            )}
            {session.canAbandonStory && (
              <>
                <p>{m.story.abandonHint}</p>
                <Button disabled={retryBlocked} onClick={() => session.abandonStory()}>
                  {m.story.abandon}
                </Button>
              </>
            )}
            {session.archivePending &&
              session.recovery.kind === 'not-found' &&
              !session.canReplayArchive && <p>{m.archive.retryUnavailable}</p>}
            {session.canAbandonArchive && (
              <>
                <p>{m.archive.abandonHint}</p>
                <Button disabled={retryBlocked} onClick={() => session.abandonArchive()}>
                  {m.archive.abandon}
                </Button>
              </>
            )}
          </MessageBarBody>
        </MessageBar>
      )}
      {session.managedImageStorageError && (
        <MessageBar intent="error">
          <MessageBarBody>
            {m.files.recoveryUnavailable}
            <p>{session.managedImageStorageError}</p>
          </MessageBarBody>
        </MessageBar>
      )}
      {session.storyStorageError && (
        <MessageBar intent="error">
          <MessageBarBody>
            {m.story.storageError}
            <p>{session.storyStorageError}</p>
          </MessageBarBody>
        </MessageBar>
      )}
      {session.archiveStorageError && (
        <MessageBar intent="error">
          <MessageBarBody>
            {m.archive.storageError}
            <p>{session.archiveStorageError}</p>
          </MessageBarBody>
        </MessageBar>
      )}
      {session.generating && (
        <div className="atlas-diagnostic" role="status">
          <Spinner size="tiny" />
          {m.generating}
          <Button size="small" onClick={session.cancelGeneration}>
            {m.generation.cancel}
          </Button>
        </div>
      )}
      {session.generationRecovery && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <strong>{m.generation.unknown}</strong>
            <p>{session.generationRecovery.reason}</p>
            <Button disabled={retryBlocked} onClick={() => void session.retryGeneration()}>
              {m.generation.replay}
            </Button>
          </MessageBarBody>
        </MessageBar>
      )}
      {session.warnings.length > 0 && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <strong>{m.deliveryWarnings}</strong>
            <ul>
              {session.warnings.map((warning, index) => (
                <li key={`${warning.code}:${index}`}>{warning.message}</li>
              ))}
            </ul>
          </MessageBarBody>
        </MessageBar>
      )}
      {session.error && (
        <PanelError
          title={m.title}
          message={
            session.error === 'save'
              ? m.saveError
              : session.error === 'readback'
                ? m.readBackError
                : session.error === 'read'
                  ? m.error
                  : session.error === 'invalid'
                    ? m.invalid
                    : m.unavailable
          }
        />
      )}
      {session.receipt?.diagnostics.map((diagnostic, index) => (
        <div className="atlas-diagnostic" role="status" key={`${diagnostic.code}:${index}`}>
          {diagnostic.message}
        </div>
      ))}
      {session.candidate && (
        <FadeRise>
          <section className="atlas-candidate" aria-label={m.candidate}>
            <strong>{m.candidate}</strong>
            <p>{m.generation.status[session.candidate.status]}</p>
            <p>
              {m.generationSummary(
                session.candidate.deltas.length,
                session.candidate.generatorVersion,
                session.candidate.seed,
              )}
            </p>
            {candidateStale && <span>{m.candidateStale}</span>}
            <p>
              {m.generationLabel(
                m.generation.completedStages,
                session.candidate.stages.map((stage) => m.generation.stages[stage]).join(' · '),
              )}
            </p>
            <ul>
              {(['terrain', 'water', 'rivers', 'settlements', 'roads', 'regions'] as const).map(
                (key) => (
                  <li key={key}>
                    {m.generationLabel(
                      m.generation.coverage[key],
                      session.candidate!.coverage[key]
                        ? m.generation.included
                        : m.generation.notIncluded,
                    )}
                  </li>
                ),
              )}
              <li>
                {session.candidate.coverage.physicalScale === 'known'
                  ? m.scaleKnown
                  : m.scaleUnknown}
              </li>
            </ul>
            <Collapsible
              className="atlas-collapsible"
              headerClassName="atlas-collapsible__header"
              bodyClassName="atlas-collapsible__body"
              header={m.generation.changes}
            >
              <ul>
                {session.candidate.deltas.map((delta) => (
                  <li key={`${delta.collection}:${delta.id}`}>
                    {m.generationChangeLabel(delta.op, delta.collection, delta.id)}
                  </li>
                ))}
              </ul>
            </Collapsible>
            <div className="atlas-actions">
              <Button
                appearance="primary"
                icon={<FluentIcon name="check" />}
                disabled={
                  blocked ||
                  candidateStale ||
                  session.canRetry ||
                  session.candidate.status !== 'ready' ||
                  !hasAdoptGenerationPort
                }
                onClick={() => void session.adoptGeneration()}
              >
                {m.adopt}
              </Button>
              <Button
                icon={<FluentIcon name="close" />}
                disabled={session.busy || session.canRetry || Boolean(session.recovery)}
                onClick={() => session.discardCandidate()}
              >
                {m.discard}
              </Button>
            </div>
            {!hasAdoptGenerationPort && <span>{m.adoptionUnavailable}</span>}
            {session.candidate.diagnostics.map((diagnostic, index) => (
              <p key={index}>{m.generationLabel(diagnostic.code, diagnostic.message)}</p>
            ))}
          </section>
        </FadeRise>
      )}
      {geometryStale && (
        <div className="atlas-diagnostic" role="alert">
          <p>{m.staleGeometry}</p>
          <Collapsible
            className="atlas-collapsible"
            headerClassName="atlas-collapsible__header"
            bodyClassName="atlas-collapsible__body"
            header={m.latestRecord}
          >
            <pre>
              {pretty(
                geometryDeltas(workspace, previews).map((delta) =>
                  ownValue(workspace[delta.collection] as Record<string, unknown>, delta.id),
                ),
              )}
            </pre>
          </Collapsible>
          <Button size="small" disabled={blocked} onClick={onRebaseGeometry}>
            {m.rebaseGeometry}
          </Button>
        </div>
      )}
    </>
  );
}
