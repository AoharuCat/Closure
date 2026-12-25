// The normal get-session handler may read native truth for display, but must keep runtime/project admission and cached context intact.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PiNativeRecoveredAuthorQuestion,
  PiNativeSessionHistoryResult,
} from '@closure/shared-contracts';
type FixtureQuestion = {
  questionId: string;
  question: string;
  candidates?: { headline: string }[];
  nativeRecovery?: {
    kind: 'interrupted-native-question';
    reference: PiNativeRecoveredAuthorQuestion;
  };
};
type FixtureMessage = {
  id: string;
  nativeEntryId?: string;
  role: string;
  content: string;
  createdAt: number;
  nativeRecovery?: FixtureQuestion['nativeRecovery'];
};

const {
  handle,
  cached,
  getSession,
  readHistory,
  generate,
  tool,
  resolveQuestion,
  stream,
  listPendingQuestions,
  abortRun,
} = vi.hoisted(() => {
  const cached: {
    id: string;
    projectPath: string;
    status: string;
    messages: FixtureMessage[];
    pendingQuestions?: FixtureQuestion[];
    contextState: { compactionCount: number };
  } = {
    status: 'idle',
    id: 'session-1',
    projectPath: process.platform === 'win32' ? 'C:\\fixture-project' : '/fixture-project',
    messages: [{ id: 'pi@11', nativeEntryId: '11', role: 'assistant', content: '', createdAt: 1 }],
    contextState: { compactionCount: 2 },
  };
  return {
    handle: vi.fn(),
    cached,
    getSession: vi.fn((id: string, path?: string) =>
      id === cached.id && (path === undefined || path === cached.projectPath) ? cached : undefined,
    ),
    resolveQuestion: vi.fn((_id: string, questionId: string, answer: { text: string }) => {
      const question = cached.pendingQuestions?.find((item) => item.questionId === questionId);
      cached.messages.push({
        id: 'fresh-author-answer',
        role: 'user',
        content: answer.text,
        createdAt: 2,
        nativeRecovery: question?.nativeRecovery,
      });
      cached.pendingQuestions = undefined;
      return { ...answer, fallback: true };
    }),
    stream: vi.fn(async (_input: Record<string, unknown>) => undefined),
    listPendingQuestions: vi.fn(() => cached.pendingQuestions ?? []),
    abortRun: vi.fn(() => true),
    readHistory: vi.fn(
      async (): Promise<PiNativeSessionHistoryResult> => ({
        status: 'ok',
        sessionId: cached.id,
        conversationId: '41',
        entries: [
          {
            entryId: '11',
            raw: {
              model: [
                {
                  role: 'assistant',
                  content: [],
                  stopReason: 'error',
                  errorMessage: 'HTTP401 fixture',
                },
              ],
            },
          },
        ],
      }),
    ),
    generate: vi.fn(),
    tool: vi.fn(),
  };
});
// Dedicated sign-in registration has its own lifecycle/owner integration tests.
const { currentReview } = vi.hoisted(() => ({
  currentReview: vi.fn((): unknown => ({ review: null, unavailable: null })),
}));
vi.mock('../main/runtime/piDurable/currentChapterReview', () => ({
  readCurrentChapterReview: currentReview,
}));
vi.mock('../main/runtime/cliBridge/antigravityAdapter', () => ({
  installAntigravityCliAdapter: vi.fn(),
}));
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  createWorkflowRuntime: () => ({
    getSession,
    resolveQuestion,
    streamMessage: stream,
    listPendingQuestions,
    abortRun,
  }),
  withProjectPersistenceAdmission: (_dir: string, fn: () => unknown) => fn(),
  setGenerateTextFn: generate,
  setTaskSlotResolver: vi.fn(),
  setModelPoolResolver: vi.fn(),
  setModelPoolCatalogResolver: vi.fn(),
  setContextPolicyProvider: vi.fn(),
  setExecuteToolFn: vi.fn(),
  registerBuiltinTools: vi.fn(),
  listSkillPackages: vi.fn(),
  setPackageEnabled: vi.fn(),
  setSkillEnabled: vi.fn(),
  updateSessionStatus: vi.fn(),
  assignmentContextWindowTokens: vi.fn(),
  setBridgeTurnFn: vi.fn(),
  setAgyBridgeModeResolver: vi.fn(),
  getBgTaskRegistry: vi.fn(),
  MAX_BG_PER_PROJECT: 3,
  setLeaderPersonaProvider: vi.fn(),
  setFocusedWorldAmendmentBridge: vi.fn(),
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));
vi.mock('../main/ipc/agyBridgeIpc', () => ({
  agyBridgeProductionDeps: vi.fn(),
  createAgyBridgeLaneModeResolver: vi.fn(),
  createAgyBridgeTurnProduction: vi.fn(),
}));
vi.mock('../main/ipc/agyBridge', () => ({ abortBridgeSession: vi.fn() }));
vi.mock('../main/ipc/agyTextAgentIpc', () => ({ installTextAgentDegradationEventFace: vi.fn() }));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  ProtocolNotImplementedError: Error,
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  enrichSlotAssignment: vi.fn(),
  resolveDefaultNativeModelRef: vi.fn(),
  resolveModel: vi.fn(),
}));
vi.mock('../main/ipc/agentImageParts', () => ({ installAgentImagePartsCore: vi.fn() }));
vi.mock('../main/research/visionAnalysis', () => ({
  prepareVisionImage: vi.fn(),
  prepareOriginalVisionImage: vi.fn(),
}));
vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: vi.fn(),
  readTaskModelSlots: vi.fn(),
  readTaskModelPools: vi.fn(),
  readUserPreferencesFromDisk: vi.fn(),
}));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: tool }));
vi.mock('../main/core/pathGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/core/pathGuard')>()),
  normalizeProjectKey: (path: string) =>
    process.platform === 'win32' ? path.replaceAll('/', '\\').toLowerCase() : path,
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureNativeOperationForAuthor: vi.fn(),
  nativeDialoguePorts: {
    readNativeSessionHistory: vi.fn(() => {
      throw new Error('execution history port must not hydrate UI');
    }),
  },
  readSessionPresentationHistory: readHistory,
  prepareOrdinaryAuthorRunPlan: vi.fn(),
}));
vi.mock('../main/runtime/nativeChapterSourceReceipt', () => ({
  createNativeChapterSourceValidator: vi.fn(),
}));
vi.mock('../main/runtime/piDurable/nativeOneShotRouting', () => ({
  extractOneShotPayload: vi.fn(),
  mapThinkingControlToNative: vi.fn(),
  oneShotResultToTextResponse: vi.fn(),
  runRoutedNativeOneShot: vi.fn(),
  runRoutedNativePreparationOneShot: vi.fn(),
  readRoutedNativeOperationSourceReceipts: vi.fn(),
  readRoutedNativeOperationSourceRevisions: vi.fn(),
}));
vi.mock('../main/core/toolNotify', () => ({
  notifyUI: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));
let registerAgentIpc: typeof import('../main/ipc/agentIpc')['registerAgentIpc'];

beforeEach(async () => {
  vi.resetModules();
  registerAgentIpc = (await import('../main/ipc/agentIpc')).registerAgentIpc;
  handle.mockClear();
  readHistory.mockClear();
  resolveQuestion.mockClear();
  stream.mockClear();
  listPendingQuestions.mockClear();
  abortRun.mockClear();
  currentReview.mockReset().mockReturnValue({ review: null, unavailable: null });
  getSession
    .mockReset()
    .mockImplementation((id: string, path?: string) =>
      id === cached.id && (path === undefined || path === cached.projectPath) ? cached : undefined,
    );
  cached.status = 'idle';
  cached.pendingQuestions = undefined;
  cached.messages = [
    { id: 'pi@11', nativeEntryId: '11', role: 'assistant', content: '', createdAt: 1 },
  ];
  readHistory.mockImplementation(async () => ({
    status: 'ok',
    sessionId: cached.id,
    conversationId: '41',
    entries: [
      {
        entryId: '11',
        raw: {
          model: [
            {
              role: 'assistant',
              content: [],
              stopReason: 'error',
              errorMessage: 'HTTP401 fixture',
            },
          ],
        },
      },
    ],
  }));
  stream.mockImplementation(async () => undefined);
}, 30_000);
function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}
function normalizeEvent(ev: unknown) {
  return ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
    ? ev
    : makeMainFrameEvent();
}
function handler(channel: string) {
  registerAgentIpc(() => null);
  const fn = handle.mock.calls.find(([name]) => name === channel)?.[1] as (
    ...args: unknown[]
  ) => Promise<unknown>;
  return (...args: unknown[]) => fn(normalizeEvent(args[0]), ...args.slice(1));
}
function setInterruptedQuestion() {
  readHistory.mockImplementation(async () => ({
    status: 'ok',
    sessionId: cached.id,
    conversationId: '41',
    entries: [
      {
        entryId: '11',
        raw: {
          conversationId: 41,
          byTaskId: 50,
          model: [
            {
              role: 'assistant',
              content: [
                {
                  type: 'toolCall',
                  name: 'ask_author',
                  id: 'author-call',
                  arguments: {
                    question: 'Which?',
                    candidates: [{ headline: 'A' }, { headline: 'B' }],
                  },
                },
              ],
              stopReason: 'toolUse',
            },
          ],
        },
      },
      {
        entryId: '12',
        raw: {
          conversationId: 41,
          model: [
            {
              role: 'toolResult',
              toolName: 'ask_author',
              toolCallId: 'author-call',
              isError: true,
            },
          ],
          presentationTask: {
            id: 51,
            conversationId: 41,
            owner: 50,
            kind: 'pi.tool',
            abortRequested: false,
            input: { assistant: 11, callId: 'author-call' },
            state: {
              status: 'terminal',
              outcome: {
                status: 'failed',
                error: { message: 'Tool ask_author was interrupted and may have partially run' },
                result: { entryId: 12 },
              },
            },
          },
        },
      },
    ],
  }));
}

describe('normal current-session read presentation wiring', () => {
  it('enriches a clone under the runtime-selected project without a model/tool call or cache write', async () => {
    const getSessionHandler = handler('agent:get-session');
    expect(getSessionHandler).toBeDefined();
    const before = structuredClone(cached);
    generate.mockClear();
    const result = await getSessionHandler(null, 'session-1');
    expect(result).toMatchObject({
      id: 'session-1',
      messages: [
        {
          nativeEntryId: '11',
          content: '',
          nativeOutcome: { status: 'failed', errorMessage: 'HTTP401 fixture' },
        },
      ],
    });
    expect(readHistory).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'session-1',
      projectPath: cached.projectPath,
      limit: 100,
    });
    expect(cached).toEqual(before);
    expect(generate).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
    readHistory.mockClear();
    expect(await getSessionHandler(null, 'session-1', 'foreign-project')).toBeNull();
    expect(await getSessionHandler(null, 'foreign-session', cached.projectPath)).toBeNull();
    expect(readHistory).not.toHaveBeenCalled();
    expect(getSession).toHaveBeenLastCalledWith('foreign-session', cached.projectPath);
  });
  it('accepts equivalent cached Windows slash/case paths while refusing a different project', async () => {
    if (process.platform !== 'win32') return;
    const getSessionHandler = handler('agent:get-session');
    const before = structuredClone(cached);
    expect(await getSessionHandler(null, cached.id, 'c:/FIXTURE-project/')).toMatchObject({
      id: cached.id,
      projectPath: cached.projectPath,
    });
    expect(await getSessionHandler(null, cached.id, 'C:/different-project')).toBeNull();
    expect(cached).toEqual(before);
  });
});

describe('recovered native question Submit', () => {
  it('hydrates a cold canonical lookup and reads labels without invoking a model', async () => {
    const get = handler('agent:get-session');
    getSession.mockImplementationOnce(() => undefined);
    const alias = cached.projectPath.replaceAll('\\', '/') + '/';
    expect(await get(null, cached.id, alias)).toMatchObject({
      id: cached.id,
      projectPath: cached.projectPath,
    });
    expect(getSession).toHaveBeenLastCalledWith(cached.id, cached.projectPath);
    expect(stream).not.toHaveBeenCalled();
  });
  it('adds only the current readonly presentation to a detached normal session response', async () => {
    const review = {
      runId: 'author-redo',
      revision: 10,
      summary: { researchSuspension: { kind: 'verify_exhausted' } },
    };
    currentReview.mockReturnValue({ review, unavailable: null });
    const get = handler('agent:get-session');
    const registrations = generate.mock.calls.length; // This mock is setGenerateTextFn, not a physical model.
    expect(await get(null, cached.id, cached.projectPath)).toMatchObject({
      currentChapterReview: review,
      currentChapterReviewUnavailable: null,
    });
    expect(currentReview).toHaveBeenCalledExactlyOnceWith({
      projectPath: cached.projectPath,
      sessionId: cached.id,
    });
    expect(cached).not.toHaveProperty('currentChapterReview');
    expect(stream).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(registrations);
    expect(tool).not.toHaveBeenCalled();
  });
  it('keeps direct/legacy absence distinct from proven current native display unavailability on the same get-session port', async () => {
    const get = handler('agent:get-session');
    expect(await get(null, cached.id, cached.projectPath)).toMatchObject({
      currentChapterReview: null,
      currentChapterReviewUnavailable: null,
    });
    const unavailable = {
      projectPath: cached.projectPath,
      sessionId: cached.id,
      runId: 'actual-current',
    };
    currentReview.mockReturnValue({ review: null, unavailable });
    expect(await get(null, cached.id, cached.projectPath)).toMatchObject({
      currentChapterReview: null,
      currentChapterReviewUnavailable: unavailable,
    });
    expect(cached).not.toHaveProperty('currentChapterReviewUnavailable');
  });
  it('does not read any checkpoint for a mismatched project', async () => {
    expect(
      await handler('agent:get-session')(null, cached.id, cached.projectPath + '-foreign'),
    ).toBeNull();
    expect(currentReview).not.toHaveBeenCalled();
  });
  it('Submit resolves once, starts the normal controlled stream once, and carries the immutable source; repeats cannot double dispatch', async () => {
    setInterruptedQuestion();
    const resolve = handler('agent:resolve-question');
    const input = [
      null,
      cached.id,
      'native-recovery:51:12',
      { kind: 'candidate', index: 1, text: 'renderer cannot replace headline' },
      cached.projectPath,
    ];
    expect(await Promise.all([resolve(...input), resolve(...input)])).toEqual([
      { fallback: false },
      { fallback: false },
    ]);
    expect(resolveQuestion).toHaveBeenCalledExactlyOnceWith(
      cached.id,
      'native-recovery:51:12',
      { kind: 'candidate', index: 1, text: 'B' },
      cached.projectPath,
    );
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
    expect(stream.mock.calls[0]?.[0]).toMatchObject({
      sessionId: cached.id,
      content: 'B',
      recoveredAuthorQuestion: {
        sourceAssistantEntryId: '11',
        toolCallId: 'author-call',
        originalToolTaskId: '51',
        resultEntryId: '12',
      },
      abortSignal: expect.any(AbortSignal),
    });
    expect(await resolve(...input)).toEqual({ fallback: false });
    await expect(
      resolve(
        null,
        cached.id,
        'native-recovery:51:12',
        { kind: 'write', text: 'different answer' },
        cached.projectPath,
      ),
    ).rejects.toThrow('native-question-answer-conflict');
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
  });
  it('expired/cancelled native sources and a busy session dispatch nothing', async () => {
    const resolve = handler('agent:resolve-question');
    await expect(
      resolve(
        null,
        cached.id,
        'native-recovery:51:12',
        { kind: 'write', text: 'answer' },
        cached.projectPath,
      ),
    ).rejects.toThrow('native-question-recovery-expired');
    setInterruptedQuestion();
    cached.status = 'running';
    await expect(
      resolve(
        null,
        cached.id,
        'native-recovery:51:12',
        { kind: 'write', text: 'answer' },
        cached.projectPath,
      ),
    ).rejects.toThrow('run already active');
    expect(resolveQuestion).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });
});
