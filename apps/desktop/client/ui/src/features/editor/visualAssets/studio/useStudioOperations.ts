import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ModelRef } from '@closure/shared-contracts';
import type {
  ImageStudioBinding,
  ImageStudioRequest,
  ImageStudioView,
  MediaUseTarget,
  StudioImagePlan,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type {
  ImageOperationHandle,
  ImageOperationPixelObservation,
  ImageOperationPreparation,
  ImageOperationStart,
  ImageOperationView,
  ImageOperationRefine,
} from '@closure/shared-contracts/contracts/image-operation';
import type { CommandOutput, CommandSession } from '@closure/novelai-core/commands';
import { requestImageStudio } from '../../../../shared/api/imageStudio';

type BoundAction<R = ImageStudioRequest> = R extends { binding: ImageStudioBinding }
  ? Omit<R, 'projectDir' | 'binding'>
  : never;
export type StudioPendingSubmission =
  | { method: 'start' | 'plan'; operationId: string }
  | {
      method: 'refine';
      handle: ImageOperationHandle;
      actionId: string;
      expectedRevision: number;
      observedRevision: number;
    };

type Send = (
  action: BoundAction,
  submission?: StudioPendingSubmission,
) => Promise<Extract<StudioWireResult, { ok: true }>>;
type Inputs = {
  projectPath: string;
  studio: ImageStudioView;
  saveDraft: () => Promise<ImageStudioView>;
  publish: (result: StudioWireResult) => void;
  setBusy: (busy: boolean) => void;
  pendingSubmission: StudioPendingSubmission | null;
  setPendingSubmission: Dispatch<SetStateAction<StudioPendingSubmission | null>>;
};

function sameBinding(a: ImageStudioBinding, b: ImageStudioBinding) {
  return (
    a.closureProjectId === b.closureProjectId &&
    a.hostSessionId === b.hostSessionId &&
    a.documentId === b.documentId
  );
}

/** Local controls and native projections only. No image history, queue or source authority is stored here. */
export function useStudioOperations(inputs: Inputs) {
  const current = useRef(inputs);
  current.current = inputs;
  const alive = useRef(true);
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [versions, setVersions] = useState<CommandOutput<'version.list'>['versions']>([]);
  const [preparation, setPreparation] = useState<ImageOperationPreparation | null>(null);
  const [operation, setOperation] = useState<ImageOperationView | null>(null);
  const operationRef = useRef<ImageOperationView | null>(null);
  const [observations, setObservations] = useState<Record<string, ImageOperationPixelObservation>>(
    {},
  );
  const submissionUnconfirmed = inputs.pendingSubmission !== null;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function run(work: (send: Send, studio: ImageStudioView) => Promise<void>, save = false) {
    if (locked.current || !alive.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    current.current.setBusy(true);
    const origin = current.current;
    let studio = origin.studio;
    const attached = () =>
      alive.current && sameBinding(studio.binding, current.current.studio.binding);
    try {
      if (save) studio = await origin.saveDraft();
      if (!attached()) return;
      const send: Send = async (action, submission) => {
        if (!attached()) throw new DOMException('Studio document changed', 'AbortError');
        const result = await requestImageStudio({
          ...action,
          projectDir: origin.projectPath,
          binding: studio.binding,
        } as ImageStudioRequest);
        if (!attached()) throw new DOMException('Studio document changed', 'AbortError');
        origin.publish(result);
        if (!result.ok) {
          if (submission && result.error.code !== 'response_failed') {
            current.current.setPendingSubmission((previous) =>
              previous === submission ? null : previous,
            );
          }
          throw new Error(result.error.message);
        }
        studio = result.view;
        return result;
      };
      await work(send, studio);
    } catch (failure) {
      if (attached()) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      locked.current = false;
      if (alive.current) {
        setBusy(false);
        current.current.setBusy(false);
      }
    }
  }

  function observe(view: ImageOperationView) {
    const previous = operationRef.current;
    if (
      previous &&
      previous.handle.operationId === view.handle.operationId &&
      previous.handle.conversationId === view.handle.conversationId &&
      previous.revision > view.revision
    )
      return;
    operationRef.current = view;
    setOperation(view);
    current.current.setPendingSubmission((pending) => {
      if (!pending) return null;
      if (pending.method !== 'refine')
        return view.handle.operationId === pending.operationId ? null : pending;
      if (
        view.handle.operationId !== pending.handle.operationId ||
        view.handle.conversationId !== pending.handle.conversationId ||
        view.revision < pending.observedRevision
      )
        return pending;
      if (
        view.revision > pending.expectedRevision &&
        view.acceptedActionIds?.includes(pending.actionId)
      )
        return null;
      return view.revision > pending.observedRevision
        ? { ...pending, observedRevision: view.revision }
        : pending;
    });
  }

  function loadVersions() {
    return run(async (send, studio) => {
      const session = studio.workbench as CommandSession;
      if (!session.activeTabId) {
        setVersions([]);
        return;
      }
      const result = await send({
        action: 'command',
        name: 'version.list',
        input: { tabId: session.activeTabId },
      });
      setVersions((result.data as CommandOutput<'version.list'>).versions);
    }, true);
  }

  function prepareTarget(model: ModelRef) {
    setPreparation(null);
    return run(async (send) => {
      const result = await send({ action: 'operation-prepare', model });
      setPreparation(result.data as ImageOperationPreparation);
    }, true);
  }

  function start(
    input: Pick<
      ImageOperationStart,
      'workVersionId' | 'directionId' | 'samples' | 'purpose' | 'maxImages'
    >,
  ) {
    if (!preparation || submissionUnconfirmed) return Promise.resolve();
    const qualified = preparation;
    return run(async (send) => {
      const submission: StudioPendingSubmission = {
        method: 'start',
        operationId: crypto.randomUUID(),
      };
      current.current.setPendingSubmission(submission);
      const result = await send(
        {
          action: 'operation',
          operation: {
            method: 'start',
            input: {
              ...input,
              operationId: submission.operationId,
              source: qualified.source,
              target: qualified.target,
            },
          },
        },
        submission,
      );
      observe(result.data as ImageOperationView);
    }, true);
  }

  function plan(input: Omit<StudioImagePlan, 'planningId' | 'expectedRevision' | 'pacing'>) {
    if (submissionUnconfirmed) return Promise.resolve();
    return run(async (send, studio) => {
      const submission: StudioPendingSubmission = {
        method: 'plan',
        operationId: crypto.randomUUID(),
      };
      current.current.setPendingSubmission(submission);
      const result = await send(
        {
          action: 'operation-plan',
          plan: { ...input, planningId: submission.operationId, expectedRevision: studio.revision },
        },
        submission,
      );
      observe(result.data as ImageOperationView);
    }, true);
  }

  function refresh(handle: ImageOperationHandle | undefined = operation?.handle) {
    return run(async (send) => {
      if (handle) {
        const result = await send({
          action: 'operation',
          operation: { method: 'reconcile', input: handle },
        });
        observe(result.data as ImageOperationView);
      } else await send({ action: 'read' });
    });
  }

  function restore(start: ImageOperationStart) {
    return run(async (send) => {
      // Main supplied this exact original. Its start idempotency restores the
      // held native owner without creating a replacement operation or resend.
      const result = await send({
        action: 'operation',
        operation: { method: 'start', input: start },
      });
      observe(result.data as ImageOperationView);
    }, true);
  }

  function select(candidateId: string) {
    if (!operation) return Promise.resolve();
    const snapshot = operation;
    return run(async (send) => {
      const result = await send({
        action: 'operation',
        operation: {
          method: 'select',
          input: {
            handle: snapshot.handle,
            actionId: crypto.randomUUID(),
            expectedRevision: snapshot.revision,
            candidateId,
          },
        },
      });
      observe(result.data as ImageOperationView);
    });
  }

  function refine(
    input: Pick<
      ImageOperationRefine,
      'workVersionId' | 'instruction' | 'keep' | 'samples' | 'inpaint'
    >,
  ) {
    if (!operation?.selectedCandidateId || submissionUnconfirmed) return Promise.resolve();
    const snapshot = operation;
    return run(async (send) => {
      const submission: StudioPendingSubmission = {
        method: 'refine',
        handle: snapshot.handle,
        actionId: crypto.randomUUID(),
        expectedRevision: snapshot.revision,
        observedRevision: snapshot.revision,
      };
      current.current.setPendingSubmission(submission);
      const result = await send(
        {
          action: 'operation',
          operation: {
            method: 'refine',
            input: {
              ...input,
              handle: snapshot.handle,
              candidateId: snapshot.selectedCandidateId!,
              actionId: submission.actionId,
              expectedRevision: snapshot.revision,
            },
          },
        },
        submission,
      );
      observe(result.data as ImageOperationView);
    }, true);
  }

  function stop() {
    if (!operation) return Promise.resolve();
    const handle = operation.handle;
    return run(async (send) => {
      const result = await send({
        action: 'operation',
        operation: { method: 'stop', input: handle },
      });
      observe(result.data as ImageOperationView);
    });
  }

  function review(candidateId: string, instruction: string) {
    if (!operation) return Promise.resolve();
    const handle = operation.handle;
    return run(async (send) => {
      const result = await send({
        action: 'operation-review',
        review: {
          handle,
          candidateId,
          instruction,
          reviewId: crypto.randomUUID(),
        },
      });
      const observation = result.data as ImageOperationPixelObservation;
      setObservations((previous) => ({ ...previous, [candidateId]: observation }));
    });
  }

  function adopt(assetId: string, target: MediaUseTarget) {
    return run(async (send, studio) => {
      await send({
        action: 'bind',
        assetId,
        target,
        expectedRevision: studio.revision,
        expectedProjectRevision: studio.projectRevision ?? -1,
      });
    }, true);
  }

  // Reuse the existing read poll for actual native planning/queued facts.
  // No renderer countdown, cooldown, wake, reservation or generation queue is created. Unknown results
  // remain explicit author recovery; no timer ever starts a new generation.
  const running =
    operation?.attempts.some(
      (attempt) => attempt.state === 'pending' || attempt.state === 'running',
    ) === true ||
    operation?.planningStatus?.state === 'planning' ||
    operation?.phase === 'queued';
  useEffect(() => {
    if (!running || busy) return;
    const timer = setTimeout(() => {
      void refresh();
    }, 1500);
    return () => clearTimeout(timer);
    // refresh reads this render's frozen native handle; no separate poll owner.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, busy, operation]);

  return {
    busy,
    error,
    versions,
    preparation,
    operation,
    observations,
    submissionUnconfirmed,
    pendingSubmission: inputs.pendingSubmission,
    loadVersions,
    prepareTarget,
    start,
    plan,
    refresh,
    restore,
    select,
    refine,
    stop,
    review,
    adopt,
    clearPreparation: () => setPreparation(null),
  };
}
