import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import { setTaskSlotResolver, __clearDurableRunBridgeForTest } from '@closure/desktop-agent';
import {
  enhancedGenerationConfigSchema,
  type PiNativeOperationRoleConfig,
} from '@closure/shared-contracts';
import { readCurrentChapterReview } from '@closure/pi-runtime-host/runtime/piDurable/currentChapterReview';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb as closeShellDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import { openDurableNativeWorkflow } from '../durableGatewayNativeWorkflowFixture';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { writeChapterTool } from '../../../../agent/src/tool/write-chapter';
import { closeDialogueHostsForProject } from '../../main/runtime/piDurable/dialogueHostRegistry';
import { rmBestEffort } from './piDurableFixture';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_READY_WRITING_RULES,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  withPreWriteReadyProtagonist,
} from './preWriteReadyFixture';

const seam = vi.hoisted(() => ({
  runtime: undefined as WorkflowRuntime | undefined,
  handle: vi.fn(),
  held: false,
  userData: '',
}));
vi.mock('electron', () => ({
  ipcMain: { handle: seam.handle },
  app: { getPath: () => seam.userData || process.env.APPDATA!, isPackaged: false },
}));
vi.mock('../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => {
    if (!seam.runtime) throw new Error('owned-runtime-unavailable');
    return seam.runtime;
  },
  acquireProjectRun: () => {
    if (seam.held) throw new Error('unexpected concurrent project lease');
    seam.held = true;
    return {
      ok: true,
      release: () => {
        seam.held = false;
      },
    };
  },
  CHAIN_RUN_LEASE_ID: 'brand-new-final-review',
  clearSessionUserStopped: () => {},
  registerStreamAbortController: () => {},
  unregisterStreamAbortController: () => {},
  setChainRunStubSession: () => {},
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'durable-chapter-fixture',
        name: 'Owned responder',
        protocol: 'openai-compatible',
        baseUrl: 'https://durable-chapter.invalid/v1',
        apiKey: 'synthetic-only',
        models: [
          { id: 'bounded-chapter', alias: 'Owned chapter', capability: 'text', enabled: true },
        ],
      },
    ],
    enhancedGeneration: enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      manualEnabled: false,
    }),
  }),
}));

import { registerClosureChainIpc } from '../../main/ipc/closureChainIpc';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  seam.runtime = undefined;
  seam.held = false;
  seam.handle.mockClear();
  setTaskSlotResolver(undefined);
  __clearDurableRunBridgeForTest();
  closeShellDb();
  for (const dir of tempDirs.splice(0)) {
    await closeDialogueHostsForProject(dir);
    revokePath(dir);
    closeDb(dir);
    rmBestEffort(dir);
  }
});

function createTwoEpisodeProjectWithOnlyCh1(dir: string) {
  const projectId = ensureProject({
    name: 'Brand-New Ch2 Final Review',
    type: 'novel',
    localFingerprint: dir,
    path: dir,
  }).projectId;
  const doc = createEmptyProjectDocument('Brand-New Ch2 Final Review');
  doc.meta.id = 'durable-work-fixture';
  doc.meta.project_id = projectId;
  doc.meta.theme = '战地黑魔少';
  Object.assign(doc, {
    creative_brief: {
      rawRequirement: '夜袭渡口与停机',
      genre: 'fantasy',
      creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
    },
    world_setting: { premise: '战地魔导航空中队守卫旧石拱桥渡口' },
    outline_v2: {
      central_conflict: '守住旧石拱桥与一号机',
      main_goal: '抵御北岸夜猎手突袭',
      phases: [{ id: 'p1', title: '第一卷', goal: '夜袭渡口与停机' }],
    },
    asset_cards: [
      withPreWriteReadyProtagonist({
        id: 'protag',
        type: 'character',
        name: '米拉',
        tier: 'core',
        summary: '机械师兼僚机',
        narrative: { storyFunction: 'protagonist' },
        desireAndBottomline: { coreDesire: '护住长机与渡口' },
        personality: { coreTraits: ['克制', '沉稳'] },
      }),
    ],
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一战', core_event: '前序遭遇战' },
      { id: 'ep-2', index: 1, title: '寒鸦落云', core_event: '夜袭渡口与一号机停机' },
    ],
    scene_graph: {
      nodes: [
        { id: 'sc-1', episodeId: 'ep-1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
        { id: 'sc-2', episodeId: 'ep-2', storyTime: 1, presentationOrder: { chapter: 1, pos: 0 } },
      ],
      edges: [],
      lines: [],
    },
    promise_registry: { promises: [], beats: [], version: 0 },
    novel: {
      chapters: [
        {
          id: '第01章',
          title: '第01章',
          sort_order: 0,
          episodeRefs: ['ep-1'],
          sections: [{ id: '第01章-section', sort_order: 0, content_file: 'chapters/第01章.md' }],
        },
      ],
      story_decisions: [],
    },
  });
  mkdirSync(join(dir, 'chapters'), { recursive: true });
  mkdirSync(join(dir, 'settings'), { recursive: true });
  writeFileSync(
    join(dir, 'chapters', '第01章.md'),
    '---\norder: 0\n---\n\n# 第01章\n\n前章正文。',
    'utf8',
  );
  writeFileSync(
    join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify(PRE_WRITE_READY_WRITING_RULES),
    'utf8',
  );
  writeFileSync(join(dir, PRE_WRITE_STYLE_MARKDOWN_PATH), PRE_WRITE_READY_STYLE_MARKDOWN, 'utf8');
  saveProject(dir, doc);
  // Keep project.yaml JSON-parseable (valid YAML 1.2) so durableGatewayNativeWorkflowFixture
  // resolves the same meta.project_id as dialogueHostRegistry's YAML parser.
  writeFileSync(join(dir, 'project.yaml'), JSON.stringify(doc, null, 2), 'utf8');
  return { projectId };
}

const ROLE_SLOTS = [
  'dispatch',
  'plan-review',
  'writer-draft',
  'writer-selfcheck',
  'review-judge',
  'multi-review',
  'revision-guard',
  'route-judge',
  'extraction',
] as const;

function buildChainRoles(runtime: WorkflowRuntime): Record<string, PiNativeOperationRoleConfig> {
  const c = runtime.captureChapterRoleToolCandidates('execution');
  const mk = (
    slot: PiNativeOperationRoleConfig['slot'],
    toolCandidates: PiNativeOperationRoleConfig['toolCandidates'],
  ): PiNativeOperationRoleConfig => ({
    slot,
    toolCandidates,
    permissionMode: 'discussion',
    maxRounds: 30,
  });
  const roles = Object.fromEntries(ROLE_SLOTS.map((s) => [s, mk(s, c[s] ?? [])]));
  roles.director = mk('dispatch', c.director);
  roles['chain-mutation'] = mk('dispatch', c['chain-mutation']);
  return roles;
}

const jsonStop = (payload: unknown) => ({
  finishReason: 'stop' as const,
  content: JSON.stringify(payload),
});

function makeLeaderAndChainResponder(
  routeDecision: 'accept_as_truth' | 'escalate_user',
  writeArgs: Record<string, unknown>,
): GenerateFn {
  let leaderRound = 0;
  const isAccept = routeDecision === 'accept_as_truth';
  return async (_messages, system) => {
    if (system.includes('Owned final-review parent')) {
      leaderRound++;
      if (leaderRound === 1) {
        const rcArgs = {
          question: '选择阅读范围',
          readContextChoices: [
            {
              episodeId: 'ep-2',
              selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
            },
          ],
        };
        return {
          finishReason: 'tool_use',
          content: '',
          toolCalls: [{ id: 'ask-rc-ch2', name: 'ask_author', arguments: JSON.stringify(rcArgs) }],
        };
      }
      if (leaderRound === 2) {
        return {
          finishReason: 'tool_use',
          content: '',
          toolCalls: [
            { id: 'write-ch2-call', name: 'write_chapter', arguments: JSON.stringify(writeArgs) },
          ],
        };
      }
      return { finishReason: 'stop', content: '已完成写章暂停交付。' };
    }
    if (system.includes('你是导演'))
      return jsonStop({ infoRelease: [], emotion: { points: [] }, atomicEdits: null });
    if (system.includes('规划审核'))
      return jsonStop({ verdict: 'pass', summary: '规划卡可写', findings: [] });
    if (system.includes('路由判决'))
      return jsonStop({ decision: routeDecision, reason: isAccept ? '终稿通过' : '需人工裁决' });
    if (system.includes('Reader-Audit') || system.includes('审核')) {
      const warnDim = [
        {
          name: 'consistency',
          findings: [
            {
              severity: 'warn',
              quote: '夜袭渡口的火光照亮河岸。',
              location: '第1段',
              explanation: '需确认节奏',
            },
          ],
        },
      ];
      return jsonStop({
        verdict: isAccept ? 'pass' : 'warn',
        summary: '审稿完成',
        dimensions: isAccept ? [] : warnDim,
        reasons: ['通过审校'],
      });
    }
    return jsonStop({
      title: '第02章',
      text: '---\norder: 1\n---\n\n# 第02章\n\n夜袭渡口的火光照亮河岸，长机强启超载压向北侧石拱桥。',
      wordCount: 2800,
      chapterId: 'ep-2',
    });
  };
}

async function runBrandNewPausedTurn(routeDecision: 'accept_as_truth' | 'escalate_user') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `brand-new-${routeDecision}-`)));
  tempDirs.push(dir);
  allowPath(dir);
  seam.userData = join(dir, '.test-appdata');
  createTwoEpisodeProjectWithOnlyCh1(dir);

  const writeArgs = {
    episodeId: 'ep-2',
    checkpointProfile: 'final_review',
    postWriteMode: 'compact_budgeted',
    chapterBrief: {
      goal: '夜袭渡口与停机',
      conflict: '高度差狙击压制',
      beats: ['油罐起火', '强启超载', '泥岸藏炉'],
    },
  };
  const fixture = await openDurableNativeWorkflow(
    dir,
    makeLeaderAndChainResponder(routeDecision, writeArgs),
  );
  closers.push(fixture.close);
  seam.runtime = fixture.runtime;

  const parent = fixture.runtime.createSession({
    projectPath: dir,
    agentName: 'creative-director',
    mode: 'discussion',
  });
  const roles = buildChainRoles(fixture.runtime);
  const abort = new AbortController().signal;
  const rcChoices = [
    {
      episodeId: 'ep-2',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'author' as const,
      },
    },
  ];
  let writeToolOutput: { output: string; metadata?: Record<string, unknown> } | undefined;

  const opCapture = captureNativeOperation(
    { projectPath: dir, roles, runPlan: { planId: 'brand-new-ch2-plan' } },
    () => ({ ceilingTokens: 1_000_000 }),
  );
  captureNativeOrdinarySource(opCapture, dir);
  const turn = await fixture.host.ports.runNativeTurn(
    {
      projectPath: dir,
      sessionId: parent.id,
      requestId: 'leader-write-ch2',
      modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
      systemPrompt: 'Owned final-review parent',
      userContent: '按终稿确认模式写第2章',
      operationCapture: opCapture,
      permissionMode: 'discussion',
      tools: [
        { id: 'ask_author', description: 'Select scope', parametersJson: { type: 'object' } },
        { id: 'write_chapter', description: 'Write chapter', parametersJson: { type: 'object' } },
      ],
      maxRounds: 4,
      abort,
      onEvent: () => undefined,
    },
    async (call) => {
      const op = { projectPath: dir, sessionId: parent.id, originalRequestId: 'leader-write-ch2' };
      const occ = {
        kind: 'live-tool' as const,
        sourceMessageId: call.sourceMessageId!,
        callId: call.callId,
        callIndex: call.callIndex!,
        toolName: call.toolName,
      };
      const ports = fixture.host.ports;
      if (call.toolName === 'ask_author') {
        const wbInit = await ports.readNativeWorkbench!({ projectPath: dir, sessionId: parent.id });
        const scope = {
          taskId: 'leader-write-ch2',
          goal: 'Write and accept brand-new 第02章',
          targets: [
            { domain: 'chapter' as const, id: '第02章' },
            { domain: 'derived' as const, id: 'ep-2' },
            { domain: 'field' as const, id: 'story_decisions' },
          ],
          toolIds: [
            'write_chapter',
            'accept_chapter_candidate',
            'chapter_write',
            'story_sync_apply',
            'write_world_events',
            'promise_ledger_update',
            'arc_ledger_update',
            'record_episode_mentions',
          ],
          termination: { kind: 'continuing' as const, condition: 'Until ch2 accepted' },
        };
        const asked = await ports.requestNativeWorkbenchExecution!({
          projectPath: dir,
          sessionId: parent.id,
          id: 'wb-q-ch2',
          text: 'Allow?',
          scope,
          expectedRevision: wbInit!.revision,
        });
        await ports.answerNativeWorkbenchExecution!({
          projectPath: dir,
          sessionId: parent.id,
          id: 'wb-a-ch2',
          questionId: 'wb-q-ch2',
          text: 'Allow',
          allow: true,
          scope,
          expectedRevision: asked.revision,
        });
        const rcQ = await ports.publishNativeReadContextQuestion!({
          operation: op,
          toolOccurrence: occ,
          params: call.args,
          questionId: 'read-context:brand-new-ch2',
          choices: rcChoices,
        });
        const answer = { kind: 'candidate' as const, index: 0, text: rcQ.candidates[0].headline };
        await ports.answerNativeReadContextQuestion!({
          projectPath: dir,
          sessionId: parent.id,
          ref: rcQ.ref,
          answer,
        });
        return { output: 'Selected ep-2 read context', metadata: { authorAnswer: answer } };
      }
      writeToolOutput = await writeChapterTool.execute(writeArgs as never, {
        sessionId: parent.id,
        projectPath: dir,
        abort,
        skillExecutor: fixture.runtime,
        nativeTurnReference: {
          sessionId: parent.id,
          originalRequestId: 'leader-write-ch2',
          toolOccurrence: occ,
        },
      });
      return { output: writeToolOutput.output, metadata: writeToolOutput.metadata };
    },
  );
  expect(turn.status).toBe('completed');
  expect(writeToolOutput?.output, JSON.stringify(writeToolOutput)).toContain('paused');
  return { dir, fixture, parent };
}

function getResumeHandler() {
  seam.handle.mockClear();
  registerClosureChainIpc(() => null);
  const resumeHandler = seam.handle.mock.calls.find(
    ([ch]) => ch === 'closure:resume-chapter-chain',
  )?.[1] as (event: unknown, input: unknown) => Promise<Record<string, unknown>>;
  expect(resumeHandler).toBeTypeOf('function');
  const mainFrame = {};
  const mainEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  return { resumeHandler, mainEvent };
}

describe('brand-new chapter final_review pause readback & accept lifecycle', () => {
  it('restores paused brand-new final_review chapter via readCurrentChapterReview and lands it cleanly on action=accept', async () => {
    const { dir, fixture, parent } = await runBrandNewPausedTurn('accept_as_truth');
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(false);

    const reviewRead = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id });
    expect(reviewRead.unavailable).toBeNull();
    expect(reviewRead.review).toMatchObject({
      projectPath: dir,
      sessionId: parent.id,
      chapterId: '第02章',
      episodeId: 'ep-2',
      summary: {
        pausedStage: 'final',
        draftContent: expect.stringContaining('夜袭渡口的火光照亮河岸'),
        reviewSummary: { verdict: 'pass' },
      },
    });
    const pausedRunId = reviewRead.review!.runId;
    const dbPath = join(dir, '.closure', 'runtime', 'pi-durable.sqlite');

    const accepted = await invokeAccept(dir, parent.id, pausedRunId);
    expect(accepted).toMatchObject({ status: 'completed', chapterPersisted: true });
    expect(accepted.errors ?? []).toEqual([]);

    const ch2Path = join(dir, 'chapters', '第02章.md');
    expect(existsSync(ch2Path)).toBe(true);
    const ch2Content = readFileSync(ch2Path, 'utf8');
    expect(ch2Content).toContain('order: 1');
    expect(ch2Content).toContain('# 第02章');
    expect(ch2Content).toContain('夜袭渡口的火光照亮河岸');
    expect((ch2Content.match(/^---$/gm) ?? []).length).toBe(2);
    expect((ch2Content.match(/^# 第02章$/gm) ?? []).length).toBe(1);

    const ch2Meta = loadProject(dir)!.novel?.chapters.find((c) => c.id === '第02章');
    expect(ch2Meta).toMatchObject({ sort_order: 1, episodeRefs: expect.arrayContaining(['ep-2']) });

    expect(readCurrentRow(dir, parent.id)).toEqual({ status: 'terminal', claim_id: null });
    const dbAfter = new Database(dbPath, { readonly: true });
    try {
      const runningRows = dbAfter
        .prepare(
          'SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? ORDER BY revision ASC',
        )
        .all(parent.id, pausedRunId) as Array<{ snapshot_json: string }>;
      const preExtractRunning = runningRows
        .map(
          (r) =>
            JSON.parse(r.snapshot_json) as { status?: string; artifacts?: Record<string, unknown> },
        )
        .find((s) => s.status === 'running' && s.artifacts?.native_manual_pre_extraction_landing);
      expect(preExtractRunning?.artifacts?.chapter_accept).toBeDefined();
      expect(preExtractRunning?.artifacts?.native_manual_pre_extraction_landing).toMatchObject({
        result: { metadata: { type: 'workbench-chapter-landed', applied: true } },
      });
    } finally {
      dbAfter.close();
    }
    expect(readCurrentChapterReview({ projectPath: dir, sessionId: parent.id })).toEqual({
      review: null,
      unavailable: null,
    });
    evictSession(parent.id);
  }, 60_000);

  it('refuses action=accept on escalate_user pause without consuming closure_pi_chapter_current', async () => {
    const { dir, parent } = await runBrandNewPausedTurn('escalate_user');
    const reviewRead = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id });
    expect(reviewRead.unavailable).toBeNull();
    expect(reviewRead.review?.chapterId).toBe('第02章');
    const res = await invokeAccept(dir, parent.id, reviewRead.review!.runId);
    expect(res.status, JSON.stringify(res)).toBe('error');
    expect(res.chapterPersisted).not.toBe(true);
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(false);
    expect(readCurrentRow(dir, parent.id)).toEqual({ status: 'paused', claim_id: null });
    evictSession(parent.id);
  }, 60_000);

  it('reports chapterPersisted=true when persistClaimedChapterSnapshotRunning fails after F1a landing', async () => {
    const { dir, fixture, parent } = await runBrandNewPausedTurn('accept_as_truth');
    const pausedRunId = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id }).review!
      .runId;
    vi.spyOn(fixture.runtime, 'persistClaimedChapterSnapshotRunning').mockRejectedValueOnce(
      new Error('simulated-running-persist-failure'),
    );
    const res = await invokeAccept(dir, parent.id, pausedRunId);
    expect(res).toMatchObject({
      status: 'error',
      chapterPersisted: true,
      derivationStale: true,
      chapterId: '第02章',
    });
    expect(res.chapter_accept).toBeDefined();
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(true);
    evictSession(parent.id);
  }, 60_000);
});

async function invokeAccept(projectPath: string, sessionId: string, expectedRunId: string) {
  const { resumeHandler, mainEvent } = getResumeHandler();
  return resumeHandler(mainEvent, {
    projectPath,
    sessionId,
    expectedRunId,
    chapterId: '第02章',
    action: 'accept',
  });
}

function readCurrentRow(dir: string, parentId: string) {
  const db = new Database(join(dir, '.closure', 'runtime', 'pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return db
      .prepare('SELECT status, claim_id FROM closure_pi_chapter_current WHERE parent_session_id=?')
      .get(parentId) as { status: string; claim_id: string | null };
  } finally {
    db.close();
  }
}
