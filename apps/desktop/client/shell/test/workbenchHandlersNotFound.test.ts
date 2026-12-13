import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchDraft } from '@closure/shared-contracts';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import {
  workbenchReadDraftHandler,
  workbenchReadHandler,
} from '../main/ipc/toolHandlers/workbenchHandlers';

const makeDraftSummary = (
  sessionId: string,
  id: string,
  version: number,
): Omit<WorkbenchDraft, 'body'> => ({
  workId: 'work-1',
  sessionId,
  id,
  version,
  title: `Draft ${id}`,
  status: 'candidate',
  updatedAtMs: 1_700_000_000_000 + version,
  discussionRefs: [],
  excluded: false,
  deleted: false,
});

const baseToolContext = {
  projectDir: 'C:/synthetic/project',
  sessionId: '76c92b20-f657-47dd-9967-9aee937ac696',
  abort: new AbortController().signal,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('workbenchHandlers missing-draft and undefined output guards', () => {
  it('returns valid JSON with found: false and matching availableRefs (capped at 5) when sessionId is misspelled', async () => {
    const requestedRef = {
      sessionId: '76c92b20-fc57-47dd-9967-9aee937ac696',
      draftId: 'world-outline',
      version: 2,
    };
    vi.spyOn(nativeDialoguePorts, 'readNativeWorkbenchDraft').mockResolvedValue(undefined);
    const discoverSpy = vi
      .spyOn(nativeDialoguePorts, 'discoverNativeWorkbenchDrafts')
      .mockResolvedValue({
        drafts: [
          makeDraftSummary('76c92b20-f657-47dd-9967-9aee937ac696', 'world-outline', 2),
          makeDraftSummary('session-other-1', 'world-outline', 1),
          makeDraftSummary('session-unrelated', 'different-draft', 4),
          makeDraftSummary('session-other-2', 'world-outline', 3),
          makeDraftSummary('session-other-3', 'world-outline', 4),
          makeDraftSummary('session-other-4', 'world-outline', 5),
          makeDraftSummary('session-other-5', 'world-outline', 6),
        ],
      });

    const result = await workbenchReadDraftHandler({
      ...baseToolContext,
      params: { ref: requestedRef },
    });

    expect(result.title).toBe('workbench_read_draft');
    expect(typeof result.output).toBe('string');
    expect(result.output.length).toBeGreaterThan(0);

    const parsed = JSON.parse(result.output) as {
      found: boolean;
      error: string;
      requestedRef: typeof requestedRef;
      availableRefs?: Array<{ sessionId: string; draftId: string; version: number }>;
      hint: string;
    };
    expect(parsed.found).toBe(false);
    expect(parsed.error).toBe('draft-not-found');
    expect(parsed.requestedRef).toEqual(requestedRef);
    expect(parsed.availableRefs).toHaveLength(5);
    expect(parsed.availableRefs).toEqual([
      {
        sessionId: '76c92b20-f657-47dd-9967-9aee937ac696',
        draftId: 'world-outline',
        version: 2,
      },
      { sessionId: 'session-other-1', draftId: 'world-outline', version: 1 },
      { sessionId: 'session-other-2', draftId: 'world-outline', version: 3 },
      { sessionId: 'session-other-3', draftId: 'world-outline', version: 4 },
      { sessionId: 'session-other-4', draftId: 'world-outline', version: 5 },
    ]);
    expect(parsed.hint).toContain('workbench_discover_drafts');
    expect(discoverSpy).toHaveBeenCalledWith({
      projectPath: baseToolContext.projectDir,
      sessionId: baseToolContext.sessionId,
      query: '',
      limit: 100,
    });
  });

  it('omits availableRefs gracefully when discovery lookup fails or returns no matches', async () => {
    const requestedRef = {
      sessionId: '76c92b20-47dd-9967-9aee937ac696',
      draftId: 'missing-draft',
      version: 1,
    };
    vi.spyOn(nativeDialoguePorts, 'readNativeWorkbenchDraft').mockResolvedValue(undefined);
    vi.spyOn(nativeDialoguePorts, 'discoverNativeWorkbenchDrafts').mockRejectedValue(
      new Error('transient-store-error'),
    );

    const result = await workbenchReadDraftHandler({
      ...baseToolContext,
      params: { ref: requestedRef },
    });

    expect(typeof result.output).toBe('string');
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    expect(parsed.found).toBe(false);
    expect(parsed.error).toBe('draft-not-found');
    expect(parsed.requestedRef).toEqual(requestedRef);
    expect(parsed).not.toHaveProperty('availableRefs');
    expect(typeof parsed.hint).toBe('string');
  });

  it('serializes found drafts verbatim and guarantees non-empty string output on workbenchReadHandler undefined', async () => {
    const existingDraft: WorkbenchDraft = {
      ...makeDraftSummary(baseToolContext.sessionId, 'world-outline', 2),
      body: 'Draft body text',
    };
    vi.spyOn(nativeDialoguePorts, 'readNativeWorkbenchDraft').mockResolvedValue(existingDraft);

    const foundResult = await workbenchReadDraftHandler({
      ...baseToolContext,
      params: {
        ref: { sessionId: baseToolContext.sessionId, draftId: 'world-outline', version: 2 },
      },
    });
    expect(JSON.parse(foundResult.output)).toEqual(existingDraft);

    vi.spyOn(nativeDialoguePorts, 'readNativeWorkbench').mockResolvedValue(
      undefined as unknown as Awaited<
        ReturnType<NonNullable<typeof nativeDialoguePorts.readNativeWorkbench>>
      >,
    );
    const readResult = await workbenchReadHandler({
      ...baseToolContext,
      params: {},
    });
    expect(readResult.title).toBe('workbench_read');
    expect(readResult.output).toBe('null');
  });
});
