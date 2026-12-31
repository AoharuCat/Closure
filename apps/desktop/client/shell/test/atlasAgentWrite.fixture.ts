import { transport } from './atlasNativeCoherentArchiveAgent.transport';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { expect, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  projectDocumentSchema,
  WORKSPACE_DIRECTORY_NAME,
  type GenerateTextPayload,
  type TextGenerationResponse,
  type NativeReadContextQuestion,
  type PiNativeToolCall,
  type WorkbenchScope,
} from '@closure/shared-contracts';
import {
  isRecord,
  makeAtlasCommand,
  type AtlasWorkspace,
  type SceneReadback,
} from '@closure/shared-contracts/atlas';

import {
  registry,
  registerBuiltinTools,
  projectToolSpecForNative,
  type ToolResult,
} from '@closure/desktop-agent';
import { setExecuteToolFn } from '../../../agent/src/tool/remote';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import { handleToolExecute } from '../main/ipc/toolExecution';
import {
  closeAllDialogueHosts,
  closeDialogueHostsForProject,
  ensureDialogueHost,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  atlasAgentIdentity,
  type AtlasAgentParams,
  type AtlasAgentToolContext,
} from '../main/atlas/agentActions';
import type { AtlasNativeDelivery } from '../main/atlas/nativeActions';
import { rmBestEffort } from './rmBestEffort';

let cleanup: (() => Promise<void>) | undefined;
export async function closeFixture() {
  await cleanup?.();
}

export async function fixture() {
  const home = (transport.home = mkdtempSync(path.join(tmpdir(), 'atlas-ai-')));
  mkdirSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = mkdtempSync(path.join(home, 'w-'));
  allowPath(root);
  cleanup = async () => {
    vi.restoreAllMocks();
    setExecuteToolFn(undefined);
    transport.provider = undefined;
    const unwatchFrame = {};
    await transport.handlers.get('project:unwatch')?.({
      sender: { id: 0, mainFrame: unwatchFrame, isDestroyed: () => false },
      senderFrame: unwatchFrame,
    } as unknown as IpcMainInvokeEvent);
    await closeDialogueHostsForProject(root);
    closeDb();
    revokePath(root);
    rmBestEffort(home);
    transport.handlers.clear();
    registry.__clearForTest();
    await closeAllDialogueHosts();
    cleanup = undefined;
  };
  const document = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Native Atlas AI'),
    episode_outlines: [{ id: 'episode-a', index: 0, chapterId: 'chapter-a', title: 'Inn' }],
    novel: {
      chapters: [
        {
          id: 'chapter-a',
          title: 'Inn',
          sort_order: 0,
          sections: [{ id: 'section-a', sort_order: 0, content_file: 'chapters/chapter-a.md' }],
        },
      ],
    },
  });
  saveProject(root, document);
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    path: root,
    localFingerprint: root,
  });
  document.meta.project_id = projectId;
  saveProject(root, document);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  writeFileSync(path.join(root, 'chapters/chapter-a.md'), 'The kitchen has a back door.');
  mkdirSync(path.join(root, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  writeFileSync(
    path.join(root, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        'atlas-write-offline': {
          version: 1,
          contextWindow: 100_000,
          maxOutputTokens: 4096,
          provenance: 'TEST controlled offline provider',
        },
      },
    }),
  );
  const frame = { url: 'file:///atlas-ai/index.html' };
  const sender = Object.assign(new EventEmitter(), {
    id: 4901,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send() {},
  });
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  registerProjectIpc();
  await transport.handlers.get('project:watch')!(event, root);
  const capture = captureAuthorizedNativeProject(event, root);
  let host = await ensureDialogueHost(root),
    native = await host.installAtlas({ projectId, capture });
  const initial = makeAtlasCommand(
    await native.read(),
    {
      projectId,
      operationId: 'author-fixture-layout',
      actor: { id: native.actorId, kind: 'author' },
    },
    [
      {
        op: 'put',
        collection: 'domains',
        id: 'inn',
        value: {
          domainId: 'inn',
          version: 0,
          title: 'Inn',
          geometryKind: 'plane',
          dimension: 2,
          ruleRefs: [],
          capabilities: { read: true, write: true, compute: ['route'], generate: [], render: [] },
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'door',
        value: {
          objectId: 'door',
          version: 0,
          title: 'Back door',
          kind: 'door',
          domainId: 'inn',
          adoption: 'adopted',
          authored: true,
          sourceRefs: [],
          geometry: { type: 'point', point: { x: 0, y: 0 } },
        },
      },
    ],
  );
  expect(await native.execute({ kind: 'edit', command: initial })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  const store = createFileRunBudgetPlanStore(root, () => {}),
    runPlan = prepareNativeAuthorRunPlan(root, store);
  registerBuiltinTools();
  // The fixture never registers an invented tool or patches its target/policy.
  // Until Root serializes the actual consumer, this prerequisite must fail.
  expect(
    registry.get('atlas_edit'),
    'actual registered Atlas writer supplier required',
  ).toBeDefined();
  setExecuteToolFn((toolId, params, ctx) =>
    handleToolExecute({ toolId, params: params as Record<string, unknown>, ...ctx }),
  );
  return {
    root,
    home,
    projectId,
    document,
    sender,
    event,
    capture,
    runPlan,
    store,
    get host() {
      return host;
    },
    get native() {
      return native;
    },
    bytes: () => readFileSync(path.join(root, 'maps/atlas.json'), 'utf8'),
    async cold() {
      await closeDialogueHostsForProject(root);
      host = await ensureDialogueHost(root);
      native = await host.installAtlas({ projectId, capture });
    },
    close: closeFixture,
  };
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;

export function titleParams(
  workspace: AtlasWorkspace,
  title: string,
): Extract<AtlasAgentParams, { intent: 'design_revision' }> {
  const object = workspace.objects.door;
  return {
    intent: 'design_revision',
    baseRevision: workspace.revision,
    preconditions: [{ collection: 'objects', id: object.objectId, version: object.version }],
    deltas: [
      { op: 'put', collection: 'objects', id: object.objectId, value: { ...object, title } },
    ],
  };
}
export async function authorTitle(f: Fixture, operationId: string, title: string) {
  const workspace = await f.native.read(),
    params = titleParams(workspace, title);
  const command = makeAtlasCommand(
    workspace,
    { projectId: f.projectId, operationId, actor: { id: f.native.actorId, kind: 'author' } },
    params.deltas,
  );
  return f.native.execute({ kind: 'edit', command });
}
export function actualActions(f: Fixture) {
  return withNativeReadonlySnapshot(f.root, (tx) =>
    tx.allSync<{ record: string; status: string | null; result_json: string | null }>(
      `SELECT e.record,o.status,o.result_json FROM entries e LEFT JOIN closure_pi_occurrences o
     ON o.occurrence_key=('atlas:'||json_extract(e.record,'$.conversationId')||':'||json_extract(e.record,'$.data.packet.operationId')||':leaf')
     WHERE json_extract(e.record,'$.kind')='closure.atlas-action'
     AND json_extract(e.record,'$.data.event.agent.kind')='native-atlas-agent-parent' ORDER BY e.id`,
    ),
  );
}

interface TurnOptions {
  approval?: 'allow' | 'deny' | 'discussion' | 'revoke' | 'foreign-target';
  scene?: boolean;
  cancelBeforeEdit?: boolean;
  deliveryMayRefuse?: boolean;
  beforeEdit?: (
    ctx: AtlasAgentToolContext,
    call: PiNativeToolCall,
    abortOriginal: () => void,
  ) => Promise<void>;
  afterEdit?: (
    ctx: AtlasAgentToolContext,
    outcome: AtlasNativeDelivery | undefined,
  ) => Promise<void>;
}

/** Actual ordinary native generation -> real author read/execution answers ->
 * accepted live task -> registered proxy/Main -> next real model input. */
export async function writingTurn(
  f: Fixture,
  label: string,
  params: AtlasAgentParams,
  options: TurnOptions = {},
) {
  const tools = ['ask_author', 'atlas_edit', 'atlas_scene_readback'].map((id) => {
    const tool = registry.get(id);
    if (!tool) throw new Error(`TEST missing actual tool ${id}`);
    return projectToolSpecForNative(tool);
  });
  const operation = {
    projectPath: f.root,
    sessionId: `atlas-ai-${label}`,
    originalRequestId: `atlas-ai-request-${label}`,
  };
  const choices: NativeReadContextQuestion['choices'] = [
    {
      episodeId: 'episode-a',
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
    },
  ];
  const questionParams = {
    question: 'Approve only this exact Atlas design revision?',
    readContextChoices: choices,
  };
  const abort = new AbortController(),
    outputs: string[] = [],
    failures: string[] = [];
  const responses: ToolResult[] = [];
  let rounds = 0,
    observed = false,
    scene: SceneReadback | undefined,
    lastContext: AtlasAgentToolContext | undefined;
  const requests = [
    { name: 'ask_author', args: questionParams },
    { name: 'atlas_edit', args: params },
    ...(options.scene ? [{ name: 'atlas_scene_readback', args: { limit: 100 } }] : []),
  ];
  transport.provider = (payload) => {
    const request = requests[rounds++];
    if (request)
      return {
        model: 'controlled-answer',
        text: '',
        finishReason: 'tool_use',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        toolCalls: [
          {
            id: `atlas-ai-call-${rounds}`,
            name: request.name,
            arguments: JSON.stringify(request.args),
          },
        ],
      };
    const wire = payload.request.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
    for (const output of outputs) expect(wire).toContain(output);
    observed = true;
    return {
      model: 'controlled-answer',
      text: 'TEST controlled model consumed the actual tool outputs.',
      finishReason: 'stop',
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
    };
  };
  const capture = captureNativeAuthorOperation(
    { projectPath: f.root, permissionMode: 'discussion', tools, roleToolCandidates: {} },
    f.runPlan,
    f.store.resolve,
  );
  if (!capture) throw new Error('TEST actual ordinary capture unavailable');
  captureNativeOrdinarySource(capture, f.root);
  const running = f.host.ports.runNativeTurn(
    {
      projectPath: f.root,
      sessionId: operation.sessionId,
      requestId: operation.originalRequestId,
      userContent:
        'Ask me for this exact maps/atlas.json design change, then use the real Atlas tool and report its native result.',
      permissionMode: 'discussion',
      modelRef: { keyId: 'atlas-write-offline', modelId: 'controlled-answer' },
      tools,
      operationCapture: capture,
      runPlan: f.runPlan,
      maxRounds: 6,
      toolErrorPolicy: 'three-consecutive-all-error-rounds',
      abort: abort.signal,
      onEvent() {},
    },
    async (call) => {
      const occurrence = {
        kind: 'live-tool' as const,
        sourceMessageId: call.sourceMessageId,
        callId: call.callId,
        callIndex: call.callIndex,
        toolName: call.toolName,
      };
      if (call.toolName === 'ask_author') {
        const question = await f.host.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: occurrence,
          params: call.args,
          choices,
          questionId: `atlas-ai-read-${label}`,
        });
        const answer = {
          kind: 'candidate' as const,
          index: 0,
          text: question.candidates[0].headline,
        };
        await f.host.ports.answerNativeReadContextQuestion!({
          projectPath: f.root,
          sessionId: operation.sessionId,
          ref: question.ref,
          answer,
        });
        if (options.approval !== 'discussion') {
          const owner = { projectPath: f.root, sessionId: operation.sessionId };
          const current = await f.host.ports.readNativeWorkbench!(owner);
          if (!current) throw new Error('TEST actual workbench state unavailable');
          const scope: WorkbenchScope = {
            taskId: operation.originalRequestId,
            goal: 'Only the requested Atlas design revision',
            targets: [
              {
                domain: 'file',
                id: options.approval === 'foreign-target' ? 'notes.txt' : 'maps/atlas.json',
              },
            ],
            toolIds: ['atlas_edit'],
            termination: { kind: 'task', taskId: operation.originalRequestId },
          };
          const asked = await f.host.ports.requestNativeWorkbenchExecution!({
            projectPath: f.root,
            sessionId: operation.sessionId,
            id: `atlas-ai-execution-${label}`,
            text: 'TEST explicit author execution question',
            scope,
            expectedRevision: current.revision,
          });
          const allowed = options.approval !== 'deny';
          const answered = await f.host.ports.answerNativeWorkbenchExecution!({
            projectPath: f.root,
            sessionId: operation.sessionId,
            id: `atlas-ai-answer-${label}`,
            questionId: `atlas-ai-execution-${label}`,
            text: allowed ? 'TEST allow only this scope' : 'TEST refuse execution',
            allow: allowed,
            ...(allowed ? { scope } : {}),
            expectedRevision: asked.revision,
          });
          expect(answered.state).toBe(allowed ? 'execution' : 'discussion');
          if (options.approval === 'revoke') {
            const actual = await f.host.ports.readNativeWorkbench!(owner);
            if (!actual) throw new Error('TEST granted native workbench unavailable');
            await f.host.ports.revokeNativeWorkbenchExecution!({
              projectPath: f.root,
              sessionId: operation.sessionId,
              expectedRevision: actual.revision,
            });
          }
        }
        return {
          output: 'TEST author read/execution answers persisted through actual native ports',
          metadata: { authorAnswer: answer },
        };
      }
      if (!isRecord(call.args))
        throw new Error('TEST genuine accepted tool arguments must be a record');
      const ctx: AtlasAgentToolContext = {
        params: call.args,
        projectDir: f.root,
        sessionId: operation.sessionId,
        abort: abort.signal,
        nativeTurnReference: {
          sessionId: operation.sessionId,
          originalRequestId: operation.originalRequestId,
          toolOccurrence: occurrence,
        },
      };
      if (call.toolName === 'atlas_edit') {
        lastContext = ctx;
        await options.beforeEdit?.(ctx, call, () =>
          abort.abort(new Error('TEST actual originating native turn cancelled')),
        );
        if (options.cancelBeforeEdit)
          abort.abort(new Error('TEST actual original cancellation before Atlas edit'));
      }
      let actualMetadata: ToolResult['metadata'];
      try {
        const tool = registry.get(call.toolName);
        if (!tool) throw new Error('TEST missing registered tool');
        const result = await tool.execute(tool.parameters.parse(ctx.params), {
          projectPath: ctx.projectDir,
          sessionId: ctx.sessionId,
          abort: ctx.abort,
          nativeTurnReference: ctx.nativeTurnReference,
        });
        actualMetadata = result.metadata;
        outputs.push(result.output);
        if (call.toolName === 'atlas_edit') {
          responses.push(result);
          await options.afterEdit?.(
            ctx,
            result.metadata?.nativeAtlasOutcome as AtlasNativeDelivery | undefined,
          );
        }
        if (call.toolName === 'atlas_scene_readback') {
          if (result.metadata?.readContextStatus === 'unavailable')
            throw new Error(`TEST actual scene read guidance: ${String(result.metadata.reason)}`);
          scene = JSON.parse(result.output);
        }
        return result;
      } catch (error) {
        process.stderr.write(
          `${JSON.stringify({
            kind: 'atlas-ai-tool-error',
            label,
            tool: call.toolName,
            metadata: actualMetadata,
            reason: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          })}\n`,
        );
        failures.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
  );
  let turn: Awaited<typeof running> | undefined, deliveryError: unknown;
  try {
    turn = await running;
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        kind: 'atlas-ai-turn-error',
        label,
        reason: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      })}\n`,
    );
    if (!(options.cancelBeforeEdit && abort.signal.aborted) && !options.deliveryMayRefuse)
      throw error;
    deliveryError = error;
    console.info('TEST actual negative native delivery refusal', error);
  } finally {
    transport.provider = undefined;
  }
  if (turn?.status !== 'completed' || failures.length)
    process.stderr.write(
      `${JSON.stringify({
        kind: 'atlas-ai-turn-result',
        label,
        turn,
        failures,
        aborted: abort.signal.aborted,
      })}\n`,
    );
  if (options.cancelBeforeEdit) {
    expect(abort.signal.aborted).toBe(true);
    expect(turn?.status).not.toBe('completed');
  } else if (!options.deliveryMayRefuse) {
    expect(turn?.status, JSON.stringify({ turn, rounds, outputs, failures })).toBe('completed');
    expect(observed, 'actual next model wire must contain the complete real tool output').toBe(
      true,
    );
  }
  return {
    turn,
    operation,
    outputs,
    responses,
    failures,
    scene,
    context: lastContext,
    deliveryError,
  };
}

export function commandIdentity(f: Fixture, ctx: AtlasAgentToolContext) {
  return atlasAgentIdentity(ctx, {
    projectPath: f.root,
    projectId: f.projectId,
    actor: f.native.actorId,
  });
}

export function setAtlasTestProvider(provider: typeof transport.provider) {
  transport.provider = provider;
}
