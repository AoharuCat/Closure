import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import { setTaskSlotResolver, __clearDurableRunBridgeForTest } from '@closure/desktop-agent';
import {
  enhancedGenerationConfigSchema,
  type PiNativeOperationRef,
  type PiNativeOperationRoleConfig,
} from '@closure/shared-contracts';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb as closeShellDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { openDurableNativeWorkflow } from '../durableGatewayNativeWorkflowFixture';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { writeChapterTool } from '../../../../agent/src/tool/write-chapter';
import { closeDialogueHostsForProject } from '../../main/runtime/piDurable/dialogueHostRegistry';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { acceptNativeChapterCandidateHandler } from '../../main/ipc/nativeChapterCandidateApply';
import { normalizeAutoCreatedChapterContent } from '../../main/ipc/chapterResumeFinalAcceptHelper';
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
  CHAIN_RUN_LEASE_ID: 'final-review-security-guards',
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

const ENHANCED_DRAFT =
  '---\norder: 1\n---\n\n# 第02章\n\n夜袭渡口的火光照亮河岸，长机强启超载压向北侧石拱桥。';

function initProject(dir: string) {
  const projectId = ensureProject({
    name: 'Final Review Security Guards',
    type: 'novel',
    localFingerprint: dir,
    path: dir,
  }).projectId;
  const doc = createEmptyProjectDocument('Final Review Security Guards');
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
  writeFileSync(join(dir, 'project.yaml'), JSON.stringify(doc, null, 2), 'utf8');
}

const STORY_SYNC_SPEC = {
  id: 'story_sync_apply',
  description: 'Apply story sync',
  parametersJson: { type: 'object' },
  manifestRevision: 'test-story-sync-v1',
};
const MENTION_SPEC = {
  id: 'record_episode_mentions',
  description: 'Record episode mentions',
  parametersJson: { type: 'object' },
  manifestRevision: 'test-mention-v1',
};

function buildRolesWithSync(runtime: WorkflowRuntime): Record<string, PiNativeOperationRoleConfig> {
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
  const slots = [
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
  const roles = Object.fromEntries(slots.map((s) => [s, mk(s, c[s] ?? [])]));
  roles.director = mk('dispatch', c.director);
  roles['chain-mutation'] = mk('dispatch', [...c['chain-mutation'], STORY_SYNC_SPEC, MENTION_SPEC]);
  return roles;
}

const jsonStop = (payload: unknown) => ({
  finishReason: 'stop' as const,
  content: JSON.stringify(payload),
});

describe('final_review accept security guards (P0-1 / P0-2 / P0-3 / P1-1)', () => {
  it('rejects unclaimed paused accept during active parent turn, rejects inactive story_sync_apply on running row, and lets post-route accepted-input read pass after durable running persist', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'final-sec-guards-')));
    tempDirs.push(dir);
    allowPath(dir);
    seam.userData = join(dir, '.test-appdata');
    initProject(dir);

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
    let leaderRound = 0;
    const responder: GenerateFn = async (_messages, system) => {
      if (system.includes('Owned sec-guard parent')) {
        leaderRound++;
        if (leaderRound === 1) {
          return {
            finishReason: 'tool_use',
            content: '',
            toolCalls: [
              {
                id: 'ask-rc',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: '选择范围',
                  readContextChoices: [
                    {
                      episodeId: 'ep-2',
                      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
                    },
                  ],
                }),
              },
            ],
          };
        }
        if (leaderRound === 2) {
          return {
            finishReason: 'tool_use',
            content: '',
            toolCalls: [{ id: 'wc', name: 'write_chapter', arguments: JSON.stringify(writeArgs) }],
          };
        }
        return { finishReason: 'stop', content: 'done' };
      }
      if (system.includes('你是导演'))
        return jsonStop({ infoRelease: [], emotion: { points: [] }, atomicEdits: null });
      if (system.includes('规划审核'))
        return jsonStop({ verdict: 'pass', summary: 'ok', findings: [] });
      if (system.includes('路由判决'))
        return jsonStop({ decision: 'accept_as_truth', reason: '终稿通过' });
      if (system.includes('Reader-Audit') || system.includes('审核'))
        return jsonStop({ verdict: 'pass', summary: 'ok', dimensions: [], reasons: ['pass'] });
      return jsonStop({
        title: '第02章',
        text: ENHANCED_DRAFT,
        wordCount: 2800,
        chapterId: 'ep-2',
      });
    };

    const fixture = await openDurableNativeWorkflow(dir, responder);
    closers.push(fixture.close);
    seam.runtime = fixture.runtime;
    const parent = fixture.runtime.createSession({
      projectPath: dir,
      agentName: 'creative-director',
      mode: 'discussion',
    });
    const roles = buildRolesWithSync(fixture.runtime);
    const abort = new AbortController().signal;
    const opCapture = captureNativeOperation(
      { projectPath: dir, roles, runPlan: { planId: 'sec-guard-plan' } },
      () => ({ ceilingTokens: 1_000_000 }),
    );
    captureNativeOrdinarySource(opCapture, dir);

    let activeTurnUnclaimedError = '';
    let childOp!: PiNativeOperationRef;
    let pausedRunId = '';
    const createPlan = { stem: '第02章', episodeIndex: 1, title: '第02章' };
    const normalizedBody = normalizeAutoCreatedChapterContent(createPlan, ENHANCED_DRAFT);

    const turn = await fixture.host.ports.runNativeTurn(
      {
        projectPath: dir,
        sessionId: parent.id,
        requestId: 'leader-sec-guard',
        modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
        systemPrompt: 'Owned sec-guard parent',
        userContent: '写第2章',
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
        const op = {
          projectPath: dir,
          sessionId: parent.id,
          originalRequestId: 'leader-sec-guard',
        };
        const occ = {
          kind: 'live-tool' as const,
          sourceMessageId: call.sourceMessageId!,
          callId: call.callId,
          callIndex: call.callIndex!,
          toolName: call.toolName,
        };
        if (call.toolName === 'ask_author') {
          const wbInit = await fixture.host.ports.readNativeWorkbench!({
            projectPath: dir,
            sessionId: parent.id,
          });
          const scope = {
            taskId: 'leader-sec-guard',
            goal: 'Write 第02章',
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
              'record_episode_mentions',
            ],
            termination: { kind: 'continuing' as const, condition: 'Until ch2 accepted' },
          };
          const asked = await fixture.host.ports.requestNativeWorkbenchExecution!({
            projectPath: dir,
            sessionId: parent.id,
            id: 'wb-q-sec',
            text: 'Allow?',
            scope,
            expectedRevision: wbInit!.revision,
          });
          await fixture.host.ports.answerNativeWorkbenchExecution!({
            projectPath: dir,
            sessionId: parent.id,
            id: 'wb-a-sec',
            questionId: 'wb-q-sec',
            text: 'Allow',
            allow: true,
            scope,
            expectedRevision: asked.revision,
          });
          const rcQ = await fixture.host.ports.publishNativeReadContextQuestion!({
            operation: op,
            toolOccurrence: occ,
            params: call.args,
            questionId: 'rc:sec-guard',
            choices: [
              {
                episodeId: 'ep-2',
                selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
              },
            ],
          });
          const answer = { kind: 'candidate' as const, index: 0, text: rcQ.candidates[0].headline };
          await fixture.host.ports.answerNativeReadContextQuestion!({
            projectPath: dir,
            sessionId: parent.id,
            ref: rcQ.ref,
            answer,
          });
          return { output: 'ok', metadata: { authorAnswer: answer } };
        }
        const out = await writeChapterTool.execute(writeArgs as never, {
          sessionId: parent.id,
          projectPath: dir,
          abort,
          skillExecutor: fixture.runtime,
          nativeTurnReference: {
            sessionId: parent.id,
            originalRequestId: 'leader-sec-guard',
            toolOccurrence: occ,
          },
        });
        const cp = await fixture.host.ports.readNativeChapterCheckpoint!({
          projectPath: dir,
          parentSessionId: parent.id,
          forCancellation: true,
        });
        childOp = cp!.operation;
        pausedRunId = cp!.ref.runId;
        // Mandatory test #2: While parent turn is STILL ACTIVE and checkpoint is UNCLAIMED 'paused',
        // attempting acceptNativeChapterCandidateHandler WITHOUT nativeTurnReference MUST fail closed!
        try {
          await fixture.host.ports.runNativeOperationTool!(
            {
              operation: childOp,
              role: 'chain-mutation',
              toolId: 'accept_chapter_candidate',
              invocationKey: `unclaimed-paused-attempt:${pausedRunId}`,
              validateSource: async () => undefined,
              params: {
                chapterId: '第02章',
                runId: pausedRunId,
                candidate: { title: '第02章', content: normalizedBody, wordCount: 2800 },
                createPlan,
                episodeId: 'ep-2',
              },
            },
            async () =>
              acceptNativeChapterCandidateHandler({
                params: {
                  chapterId: '第02章',
                  runId: pausedRunId,
                  candidate: { title: '第02章', content: normalizedBody, wordCount: 2800 },
                  createPlan,
                  episodeId: 'ep-2',
                },
                projectDir: dir,
                sessionId: parent.id,
                abort,
              }),
          );
        } catch (err) {
          activeTurnUnclaimedError = err instanceof Error ? err.message : String(err);
        }
        return { output: out.output, metadata: out.metadata };
      },
    );
    expect(turn.status).toBe('completed');
    expect(activeTurnUnclaimedError).toBeTruthy();
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(false);

    // Now claim, land via accept_chapter_candidate, and persist durable 'running' checkpoint BEFORE E-stage.
    const snap = (await fixture.runtime.loadChainSnapshotForResume(parent.id, dir, pausedRunId))!;
    await fixture.runtime.claimChapterSnapshotForResume(parent.id, dir, pausedRunId);
    const acceptArtifact = {
      chapterId: '第02章',
      runId: pausedRunId,
      candidate: { title: '第02章', content: normalizedBody, wordCount: 2800 },
    };
    const landed = await fixture.runtime.runChapterAuthorAction<{
      output: string;
      metadata?: Record<string, unknown>;
    }>(
      parent.id,
      { ...acceptArtifact, createPlan, episodeId: 'ep-2' },
      () =>
        acceptNativeChapterCandidateHandler({
          params: { ...acceptArtifact, createPlan, episodeId: 'ep-2' },
          projectDir: dir,
          sessionId: parent.id,
          abort,
        }),
      'ordinary-land',
    );
    expect(landed.metadata?.type).toBe('workbench-chapter-landed');
    expect(landed.metadata?.applied).toBe(true);
    snap.artifacts.chapter_accept = acceptArtifact;
    snap.artifacts.native_manual_pre_extraction_landing = {
      candidate: acceptArtifact,
      result: landed,
    };
    await fixture.runtime.persistClaimedChapterSnapshotRunning(parent.id, snap);

    // Verify SQLite immediately holds status='running' with chapter_accept & landing receipt.
    const db = new Database(join(dir, '.closure', 'runtime', 'pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const cur = db
        .prepare(
          'SELECT status, claim_id FROM closure_pi_chapter_current WHERE parent_session_id=?',
        )
        .get(parent.id) as { status: string; claim_id: string | null };
      expect(cur).toEqual({ status: 'running', claim_id: null });
    } finally {
      db.close();
    }

    // Mandatory test #3 (P0-1): Unclaimed 'running' row for story_sync_apply with inactive parent turn MUST be rejected.
    await expect(
      fixture.host.ports.runNativeOperationTool!(
        {
          operation: childOp,
          role: 'chain-mutation',
          toolId: 'story_sync_apply',
          invocationKey: `story-sync-inactive:${pausedRunId}`,
          validateSource: async () => undefined,
          params: { patches: [] },
        },
        async () => ({ output: 'must-not-run' }),
      ),
    ).rejects.toThrow(
      /native-chapter-parent-turn-inactive|native-one-shot-original-live-task-window-unsupported/,
    );

    // Mandatory test #1 (post-route DB reader): readNativeChapterAcceptedInputInTx succeeds on durable 'running' checkpoint
    // (proven via record_episode_mentions advancing past readNativeChapterAcceptedInputInTx to node-scope check!).
    await expect(
      fixture.host.ports.runNativeOperationTool!(
        {
          operation: childOp,
          role: 'chain-mutation',
          toolId: 'record_episode_mentions',
          invocationKey: `mention-after-running:${pausedRunId}`,
          validateSource: async () => undefined,
          params: { episodeId: 'ep-2', mentions: [] },
        },
        async () => ({ output: 'should-fail-only-on-node-scope' }),
      ),
    ).rejects.toThrow(/native-mention-original-node-required/);

    evictSession(parent.id);
  }, 60_000);
});
