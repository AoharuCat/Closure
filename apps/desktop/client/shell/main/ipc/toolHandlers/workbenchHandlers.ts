import { readLeaderPersonaConfig, sanitizePersonaQuirksFromPayload } from '@closure/desktop-agent';
import {
  workbenchModelDraftWriteSchema,
  type NativeDialoguePorts,
} from '@closure/shared-contracts';
import {
  isWorkbenchDraftBlockedForTrack,
  resolveWorkbenchDraftAllowAdult,
  resolveWorkbenchDraftWriteScope,
  sanitizeValueForFactsOnlyCanon,
} from '../dualTrackShellHelpers';
import type { ToolHandler } from './types';

async function getNativeDialoguePorts(): Promise<NativeDialoguePorts> {
  const { nativeDialoguePorts } = await import('../../runtime/piDurable/dialogueHostRegistry');
  return nativeDialoguePorts;
}

/** Model tools expose requests and controlled drafts. Author answers are UI/main only. */
const MAX_AVAILABLE_DRAFT_REFS = 5;
const DRAFT_NOT_FOUND_HINT =
  'Draft not found for the given ref. Call workbench_discover_drafts or use an exact (sessionId, draftId, version) from availableRefs.';

export const workbenchReadHandler: ToolHandler = async ({ projectDir, sessionId }) => {
  const ports = await getNativeDialoguePorts();
  return {
    title: 'workbench_read',
    output: JSON.stringify(
      (await ports.readNativeWorkbench?.({ projectPath: projectDir, sessionId })) ?? null,
    ),
  };
};
export const workbenchRequestExecutionHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
}) => {
  const ports = await getNativeDialoguePorts();
  if (!ports.requestNativeWorkbenchExecution) throw new Error('workbench-native-port-unavailable');
  const result = await ports.requestNativeWorkbenchExecution({
    ...params,
    projectPath: projectDir,
    sessionId,
  } as Parameters<NonNullable<NativeDialoguePorts['requestNativeWorkbenchExecution']>>[0]);
  return {
    title: 'workbench_request_execution',
    output: JSON.stringify(result ?? null),
    metadata: { type: 'workbench-question', authority: result },
  };
};
export const workbenchWriteDraftHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
}) => {
  const ports = await getNativeDialoguePorts();
  if (!ports.writeNativeWorkbenchDraft) throw new Error('workbench-native-port-unavailable');
  const persona = await readLeaderPersonaConfig({ projectPath: projectDir, sessionId });
  const sanitizedParams = sanitizePersonaQuirksFromPayload(params, persona).value;
  const input = workbenchModelDraftWriteSchema.parse({
    ...(sanitizedParams as Record<string, unknown>),
    projectPath: projectDir,
    sessionId,
  });
  const allowAdult = resolveWorkbenchDraftAllowAdult(projectDir, sessionId);
  resolveWorkbenchDraftWriteScope({
    allowAdult,
    title: input.draft.title,
    body: input.draft.body,
  });
  const result = await ports.writeNativeWorkbenchDraft(input);
  return {
    title: 'workbench_write_draft',
    output: JSON.stringify(result ?? null),
    metadata: { type: 'workbench-draft', draft: result },
  };
};
export const workbenchReadDraftHandler: ToolHandler = async ({ params, projectDir, sessionId }) => {
  const ports = await getNativeDialoguePorts();
  if (!ports.readNativeWorkbenchDraft) throw new Error('workbench-native-port-unavailable');
  const allowAdult = resolveWorkbenchDraftAllowAdult(projectDir, sessionId);
  const rawDraft = await ports.readNativeWorkbenchDraft({
    ...params,
    projectPath: projectDir,
    sessionId,
  } as Parameters<NonNullable<NativeDialoguePorts['readNativeWorkbenchDraft']>>[0]);
  const draft =
    rawDraft &&
    isWorkbenchDraftBlockedForTrack(rawDraft as unknown as Record<string, unknown>, allowAdult)
      ? undefined
      : rawDraft;
  if (draft === undefined || draft === null) {
    const rawRef = (params as { ref?: unknown } | undefined)?.ref;
    const requestedRef =
      rawRef && typeof rawRef === 'object' && !Array.isArray(rawRef) ? rawRef : null;
    const requestedDraftId =
      requestedRef && typeof (requestedRef as { draftId?: unknown }).draftId === 'string'
        ? (requestedRef as { draftId: string }).draftId
        : undefined;
    let availableRefs: Array<{ sessionId: string; draftId: string; version: number }> = [];
    if (requestedDraftId && ports.discoverNativeWorkbenchDrafts) {
      try {
        const discovered = await ports.discoverNativeWorkbenchDrafts({
          projectPath: projectDir,
          sessionId,
          query: '',
          limit: 100,
        });
        if (discovered && Array.isArray(discovered.drafts)) {
          availableRefs = discovered.drafts
            .filter((item) => item.id === requestedDraftId)
            .slice(0, MAX_AVAILABLE_DRAFT_REFS)
            .map((item) => ({
              sessionId: item.sessionId,
              draftId: item.id,
              version: item.version,
            }));
        }
      } catch {
        // Discovery fallback is best-effort; omit availableRefs on lookup failure.
      }
    }
    return {
      title: 'workbench_read_draft',
      output: JSON.stringify({
        found: false,
        error: 'draft-not-found',
        requestedRef,
        ...(availableRefs.length > 0 ? { availableRefs } : {}),
        hint: DRAFT_NOT_FOUND_HINT,
      }),
    };
  }
  return {
    title: 'workbench_read_draft',
    output: JSON.stringify(draft),
  };
};
export const workbenchDiscoverDraftsHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
}) => {
  const ports = await getNativeDialoguePorts();
  if (!ports.discoverNativeWorkbenchDrafts) throw new Error('workbench-native-port-unavailable');
  const allowAdult = resolveWorkbenchDraftAllowAdult(projectDir, sessionId);
  const discovered = await ports.discoverNativeWorkbenchDrafts({
    ...params,
    projectPath: projectDir,
    sessionId,
  } as Parameters<NonNullable<NativeDialoguePorts['discoverNativeWorkbenchDrafts']>>[0]);
  const safeDiscovered =
    !allowAdult && discovered && Array.isArray(discovered.drafts)
      ? {
          ...discovered,
          drafts: discovered.drafts.filter(
            (d) => !isWorkbenchDraftBlockedForTrack(d as unknown as Record<string, unknown>, false),
          ),
        }
      : discovered;
  return {
    title: 'workbench_discover_drafts',
    output: JSON.stringify(safeDiscovered ?? null),
  };
};

export const workbenchReadDiscussionHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
}) => {
  const ports = await getNativeDialoguePorts();
  if (!ports.readNativeWorkbenchDiscussion) throw new Error('workbench-native-port-unavailable');
  const allowAdult = resolveWorkbenchDraftAllowAdult(projectDir, sessionId);
  const discussion = await ports.readNativeWorkbenchDiscussion({
    ...params,
    projectPath: projectDir,
    sessionId,
  } as Parameters<NonNullable<NativeDialoguePorts['readNativeWorkbenchDiscussion']>>[0]);
  const rawOutput =
    typeof discussion === 'string' && discussion.length > 0
      ? discussion
      : JSON.stringify(discussion ?? null);
  let output = rawOutput;
  if (!allowAdult && rawOutput) {
    try {
      output = JSON.stringify(sanitizeValueForFactsOnlyCanon(JSON.parse(rawOutput)));
    } catch {
      output = sanitizeValueForFactsOnlyCanon(rawOutput);
    }
  }
  return {
    title: 'workbench_read_discussion',
    output,
  };
};
