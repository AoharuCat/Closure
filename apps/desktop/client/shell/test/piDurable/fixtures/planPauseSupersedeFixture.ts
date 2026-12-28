import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { PiNativeOperationRef, PiNativeOperationRoleConfig } from '@closure/shared-contracts';
import { createEmptyProjectDocument } from '../../../main/sync';
import { createWorkflowRuntime, RunStateStore, setTaskSlotResolver } from '@closure/desktop-agent';
import { closeDb } from '../../../../../agent/src/agent/persistence';
import { openClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../../../main/runtime/nativeChapterSourceReceipt';
import { rmBestEffort } from '../piDurableFixture';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { setAgentRuntimeInternal } from '../../../main/ipc/agentIpc/runLeaseRegistry';

const mainRef = { keyId: 'plan-sup-main', modelId: 'main' };
const planRef = { keyId: 'plan-sup-plan', modelId: 'plan' };
const USAGE = { promptTokens: 4, completionTokens: 6, totalTokens: 10 };
const SLOTS = [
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

export type PlanPauseAuthorArg = {
  originalRequestId: string;
  params: { episodeId: string };
  toolOccurrence: {
    kind: 'live-tool';
    sourceMessageId: string;
    callId: string;
    callIndex: number;
    toolName: string;
  };
};

export async function createPlanPauseSupersedeFixture(
  cleanup: Array<() => Promise<void>>,
  options?: { verdict?: 'escalate' | 'pass'; sameTurnRetry?: boolean },
) {
  const projectPath = mkdtempSync(join(tmpdir(), 'plan-pause-supersede-'));
  allowPath(projectPath);
  _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));
  writeFileSync(
    join(projectPath, 'project.yaml'),
    JSON.stringify(createEmptyProjectDocument('Plan Supersede')),
  );

  let turnStep = 0;
  setTaskSlotResolver(() => planRef);
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      if (call.payload.ref.keyId === planRef.keyId) {
        const escalate = (options?.verdict ?? 'escalate') === 'escalate';
        const body = escalate
          ? {
              verdict: 'escalate',
              summary: 'Conflict before draft',
              findings: [
                { dimension: 'red-line', severity: 'hard', grounding: 'ep1', note: 'Fix outline' },
              ],
            }
          : { verdict: 'pass', summary: 'Approved', findings: [] };
        return {
          model: planRef.modelId,
          text: JSON.stringify(body),
          finishReason: 'stop',
          usage: USAGE,
        };
      }
      const lastRole = call.payload.request.messages.at(-1)?.role;
      if (options?.sameTurnRetry && lastRole === 'tool' && turnStep === 1) {
        turnStep = 2;
        return {
          model: mainRef.modelId,
          text: '',
          finishReason: 'tool_use',
          toolCalls: [{ id: 'wc-retry', name: 'write_chapter', arguments: '{"episodeId":"ep1"}' }],
          usage: USAGE,
        };
      }
      if (lastRole === 'tool') {
        return { model: mainRef.modelId, text: 'Done.', finishReason: 'stop', usage: USAGE };
      }
      turnStep = 1;
      return {
        model: mainRef.modelId,
        text: '',
        finishReason: 'tool_use',
        toolCalls: [
          { id: `wc-${Date.now()}`, name: 'write_chapter', arguments: '{"episodeId":"ep1"}' },
        ],
        usage: USAGE,
      };
    },
  });
  for (const ref of [mainRef, planRef]) {
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'fixture',
      contextWindow: 65_536,
      maxOutputTokens: 2048,
    });
  }
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
  });
  const runtime = createWorkflowRuntime({
    runState: new RunStateStore(),
    generate: async () => {
      throw new Error('unowned generate forbidden');
    },
    nativeDialogue: {
      ...host.ports,
      createNativeChapterSourceValidator: (input) =>
        createNativeChapterSourceValidator({
          ...input,
          readOriginalSourceRevisions: (req) => host.ports.readNativeOperationSourceRevisions!(req),
          readReceipts: (req) => host.ports.readNativeOperationSourceReceipts!(req),
        }),
    },
  });
  const parent = runtime.createSession({ projectPath, agentName: 'creative-director' });
  setAgentRuntimeInternal(runtime);
  let db: Database.Database | undefined;
  const database = () =>
    (db ??= new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite')));
  cleanup.push(async () => {
    runtime.clearChainSnapshot(parent.id);
    db?.close();
    await host.close();
    revokePath(projectPath);
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  const buildRoles = (): Record<string, PiNativeOperationRoleConfig> => {
    const c = runtime.captureChapterRoleToolCandidates('auto');
    const roles: Record<string, PiNativeOperationRoleConfig> = {
      director: {
        slot: 'dispatch',
        toolCandidates: c.director,
        permissionMode: 'auto',
        maxRounds: 15,
      },
    };
    for (const slot of SLOTS) {
      roles[slot] = { slot, toolCandidates: c[slot] ?? [], permissionMode: 'auto', maxRounds: 15 };
    }
    return roles;
  };

  const runTurn = (requestId: string, onTool: (author: PlanPauseAuthorArg) => Promise<string>) =>
    host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: parent.id,
        requestId,
        modelRef: mainRef,
        operationCapture: captureNativeOperation(
          { projectPath, roles: buildRoles(), runPlan: { planId: 'plan-sup' } },
          () => ({ ceilingTokens: 1_000_000 }),
        ),
        userContent: requestId,
        permissionMode: 'auto',
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => undefined,
        tools: [
          {
            id: 'write_chapter',
            description: 'Write chapter',
            parametersJson: {
              type: 'object',
              properties: { episodeId: { type: 'string' } },
              required: ['episodeId'],
            },
          },
        ],
      },
      async (call) => ({
        output: await onTool({
          originalRequestId: requestId,
          params: { episodeId: 'ep1' },
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId!,
            callId: call.callId,
            callIndex: call.callIndex!,
            toolName: call.toolName,
          },
        }),
      }),
    );

  const runChain = (
    author: PlanPauseAuthorArg,
    goal: string,
    pauseStages: ('brief' | 'draft' | 'final')[] = [],
  ) =>
    runtime.runChapterChain(
      parent.id,
      {
        scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
        chapter_brief_input: { episodeId: 'ep1', brief: { goal } },
        settings_context: 'Settings',
        promise_registry: { promises: [], beats: [], version: 0 },
      },
      {
        mode: { pauseStages, escalateMode: 'ask' },
        nativeOperation: {
          original: { sessionId: parent.id, ...author },
          basis: {
            version: 1,
            project: readNativeChapterProjectDocument(projectPath),
            style: { state: 'absent' },
            world: { state: 'absent' },
            priorChapters: [],
          },
        },
      },
    );

  const readCurrent = () =>
    database()
      .prepare(
        'SELECT run_id, revision, status FROM closure_pi_chapter_current WHERE parent_session_id=?',
      )
      .get(parent.id) as { run_id: string; revision: number; status: string } | undefined;

  const readLatestOp = () => {
    const cur = readCurrent()!;
    const row = database()
      .prepare(
        'SELECT operation_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=?',
      )
      .get(parent.id, cur.run_id, cur.revision) as { operation_json: string };
    return JSON.parse(row.operation_json) as PiNativeOperationRef;
  };

  const readCancelled = (businessId: string) => {
    const conv = database()
      .prepare(
        'SELECT conversation_id FROM closure_pi_session_map WHERE business_id=? AND project_path=?',
      )
      .get(businessId, projectPath) as { conversation_id: string };
    return (
      database()
        .prepare(
          "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        )
        .get(conv.conversation_id) as { cancelled: number }
    ).cancelled;
  };

  const setSubmissionStatus = (requestId: string, status: string) => {
    const row = database()
      .prepare('SELECT id, record FROM submissions WHERE request_id=?')
      .get(requestId) as { id: number; record: string } | undefined;
    if (!row) throw new Error(`missing submission for ${requestId}`);
    const parsed = JSON.parse(row.record) as Record<string, unknown>;
    parsed.status = status;
    database()
      .prepare('UPDATE submissions SET record=? WHERE id=?')
      .run(JSON.stringify(parsed), row.id);
  };

  return {
    projectPath,
    host,
    runtime,
    parent,
    database,
    runTurn,
    runChain,
    readCurrent,
    readLatestOp,
    readCancelled,
    setSubmissionStatus,
  };
}
