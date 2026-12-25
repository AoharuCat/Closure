import { expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createWorkflowRuntime,
  registry,
  setTaskSlotResolver,
  setGenerateTextFn,
  type ToolResult,
} from '@closure/desktop-agent';
import {
  generateTextPayloadSchema,
  type GenerateTextPayload,
  type PiNativeChildInput,
  type PiNativeToolExecute,
  type WorkbenchScope,
} from '@closure/shared-contracts';
import {
  GEOGRAPHY_GENERATOR_VERSION,
  isRecord,
  makeAtlasCommand,
  type GenerationRequest,
} from '@closure/shared-contracts/atlas';
import {
  fixture,
  closeFixture,
  setAtlasTestProvider,
  titleParams,
  type Fixture,
} from './atlasAgentWrite.fixture';
import { freshRpc, nativeReplayState } from './atlasAgentPublicReplay.support';
import { setExecuteToolFn } from '../../../agent/src/tool/remote';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { handleGenerateText } from '../main/ipc/modelGatewayIpc';
import * as nativeAtlas from '../main/atlas/nativeActions';
import type { AtlasAgentToolContext } from '../main/atlas/agentActions';
import type { AtlasOperationAcceptedInput } from '../main/atlas/agentOperationProof';
import {
  atlasTerminalSchema,
  readAtlasInnerTerminalInTx,
  readAtlasLink,
  readAtlasOuterProducer,
} from '../main/atlas/agentOperationRecords';
import type { AtlasStoredOuterRow } from '../main/atlas/agentOperationRecords';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';

import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';

// Extends the existing genuine native/Main fixture. Only the external provider,
// headless Electron transport and observations/faults on real operations vary.
export async function operationFixture() {
  let held: ClosurePiDurableRuntime | undefined;
  const install = nativeAtlas.installAtlasNativeHost;
  const tap = () =>
    vi.spyOn(nativeAtlas, 'installAtlasNativeHost').mockImplementation((input) => {
      held = input.runtime;
      return install(input);
    });
  tap();
  const f = await fixture(),
    cold = f.cold.bind(f);
  const result = Object.assign(f, {
    runtime: () => {
      if (!held) throw new Error('TEST actual held native installation required');
      return held;
    },
    tap,
    async cold() {
      tap();
      await cold();
    },
  });
  setTaskSlotResolver(() => ({ keyId: 'atlas-write-offline', modelId: 'controlled-answer' }));
  return result;
}
export type OperationFixture = Awaited<ReturnType<typeof operationFixture>>;
export async function closeOperationFixture() {
  setTaskSlotResolver(undefined);
  await closeFixture();
}
export const operationParams = (f: Fixture, label: string) =>
  f.native.read().then((w) => titleParams(w, label));
export const request = (baseRevision: number, seed = 'ac06-real-seed'): GenerationRequest => ({
  generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
  seed,
  baseRevision,
  mapId: 'map',
  layerId: 'layer',
  domainId: 'inn',
  frameId: 'frame',
  idPrefix: 'ac06',
  width: 8,
  height: 8,
  origin: { x: 0, y: 0 },
  cellSize: 1,
  waterLevel: 0.25,
  settlementCount: 2,
  riverCount: 1,
  regionCount: 1,
  template: 'fantasy',
});
export async function seedGeneration(f: Fixture) {
  const w = await f.native.read();
  if (w.maps.map) return;
  const command = makeAtlasCommand(
    w,
    {
      projectId: f.projectId,
      operationId: 'ac06-author-layout',
      actor: { id: f.native.actorId, kind: 'author' },
    },
    [
      {
        op: 'put',
        collection: 'frames',
        id: 'frame',
        value: {
          frameId: 'frame',
          domainId: 'inn',
          version: 0,
          spaceKind: 'metric',
          unit: 'km',
          precision: '1',
        },
      },
      {
        op: 'put',
        collection: 'maps',
        id: 'map',
        value: {
          mapId: 'map',
          domainId: 'inn',
          frameId: 'frame',
          title: 'World',
          viewKind: 'region',
          version: 0,
          submapLinks: [],
        },
      },
      {
        op: 'put',
        collection: 'layers',
        id: 'layer',
        value: {
          layerId: 'layer',
          mapId: 'map',
          title: 'Terrain',
          version: 0,
          order: 0,
          visible: true,
          locked: false,
        },
      },
    ],
  );
  expect(await f.native.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
}
export interface OperationOptions {
  tool?: 'atlas_edit' | 'atlas_operation';
  approval?: 'allow' | 'deny' | 'revoke' | 'wrongtarget';
  scene?: boolean;
  capabilities?: boolean;
  beforeChild?: (input: PiNativeChildInput) => Promise<void>;
  beforeMain?: (
    ctx: AtlasAgentToolContext,
    call: 'atlas_edit' | 'atlas_operation',
    cancelParent: () => void,
    cancelChild: () => void,
  ) => Promise<void>;
  afterMain?: (ctx: AtlasAgentToolContext, result: ToolResult) => Promise<void>;
  childParams?: Record<string, unknown>;
  enablingTotalTokens?: number;
  expectedRefusal?: string;
}
export async function runOperation(
  f: OperationFixture,
  label: string,
  params: Record<string, unknown>,
  options: OperationOptions = {},
) {
  f.tap();
  const toolId = options.tool ?? 'atlas_operation',
    parentAbort = new AbortController(),
    childAbort = new AbortController();
  let parentRound = 0,
    childActive = false,
    childEmitted = false,
    presented = false,
    authorFailure: unknown;
  let childInput: PiNativeChildInput | undefined, context: AtlasAgentToolContext | undefined;
  let childContext: AtlasAgentToolContext | undefined;
  const parentWires: string[][] = [],
    responses: ToolResult[] = [],
    errors: string[] = [];
  const mainErrors: Array<{
    toolId: string;
    nativeTurnReference: AtlasAgentToolContext['nativeTurnReference'];
    message: string;
  }> = [];
  const offeredTools: string[][] = [];
  const child = f.host.ports.runNativeChild.bind(f.host.ports);
  const childSpy = vi
    .spyOn(f.host.ports, 'runNativeChild')
    .mockImplementation(async (input, execute: PiNativeToolExecute) => {
      childInput = input;
      expect(input.operation).toMatchObject({
        source: 'atlas-authoring',
        localRoot: true,
        attempt: 1,
      });
      await options.beforeChild?.(input);
      childActive = true;
      // This controller is the actual native child's admitted originating signal,
      // not a replacement reader/RPC signal and not a mocked original guard.
      try {
        return await child(
          { ...input, abort: AbortSignal.any([input.abort, childAbort.signal]) },
          execute,
        );
      } finally {
        childActive = false;
      }
    });
  const observedPorts = nativeDialoguePorts;
  const runtime = createWorkflowRuntime({
    nativeDialogue: observedPorts,
    onRuntimeEvent(sessionId, event) {
      if (event.type !== 'question_pending') return;
      const question = event.data;
      void (async () => {
        const ref = question.readContextQuestion,
          candidate = question.candidates?.[0];
        if (!ref || !candidate)
          throw new Error('TEST actual published native read candidate required');
        const answer = { kind: 'candidate' as const, index: 0, text: candidate.headline };
        await f.host.ports.answerNativeReadContextQuestion!({
          projectPath: f.root,
          sessionId,
          ref,
          answer,
        });
        const operation = withNativeReadonlySnapshot(f.root, (tx) => {
          const row = tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(ref.entryId),
          );
          const entry: unknown = JSON.parse(row?.record ?? 'null');
          if (
            !isRecord(entry) ||
            !isRecord(entry.data) ||
            !isRecord(entry.data.operation) ||
            typeof entry.data.operation.originalRequestId !== 'string'
          )
            throw new Error('TEST actual question original required');
          return entry.data.operation.originalRequestId;
        });
        const owner = { projectPath: f.root, sessionId },
          state = await f.host.ports.readNativeWorkbench!(owner);
        if (!state) throw new Error('TEST actual Workbench owner required');
        const scope: WorkbenchScope = {
          taskId: operation,
          goal: 'Exact AC06 operation',
          targets: [
            {
              domain: 'file',
              id: options.approval === 'wrongtarget' ? 'notes.txt' : 'maps/atlas.json',
            },
          ],
          toolIds: [toolId],
          termination: { kind: 'task', taskId: operation },
        };
        const asked = await f.host.ports.requestNativeWorkbenchExecution!({
          ...owner,
          id: `ac06-question-${label}`,
          text: 'Allow this exact Atlas operation and its one configured writer step?',
          scope,
          expectedRevision: state.revision,
        });
        const allow = options.approval !== 'deny';
        await f.host.ports.answerNativeWorkbenchExecution!({
          ...owner,
          id: `ac06-answer-${label}`,
          questionId: `ac06-question-${label}`,
          text: allow ? 'Allow exact scope' : 'Deny',
          allow,
          ...(allow ? { scope } : {}),
          expectedRevision: asked.revision,
        });
        if (options.approval === 'revoke') await revoke(f, sessionId);
        // Match the Main author-answer adapter: project the genuine host state
        // before waking the tool waiter and refreshing its offered tools.
        await runtime.refreshWorkbenchAuthority(sessionId);
        runtime.resolveQuestion(sessionId, question.questionId, answer, f.root);
      })().catch((error) => {
        authorFailure = error;
        parentAbort.abort(error);
      });
    },
  });
  const session = runtime.createSession({
    agentName: 'authoring',
    projectPath: f.root,
    mode: 'discussion',
  });
  setExecuteToolFn(async (id, operands, rpc) => {
    if (!isRecord(operands)) throw new Error('TEST actual accepted args must be a record');
    const ctx: AtlasAgentToolContext = { ...rpc, params: operands };
    if (id === toolId) {
      if (ctx.nativeTurnReference?.sessionId?.startsWith('atlas-child:')) childContext = ctx;
      else context = ctx;
      await options.beforeMain?.(
        ctx,
        toolId,
        () => parentAbort.abort(new Error('TEST genuine originating controller cancelled')),
        () => childAbort.abort(new Error('TEST genuine originating child controller cancelled')),
      );
    }
    let result: ToolResult;
    try {
      result = await handleToolExecute({ toolId: id, ...ctx });
    } catch (error) {
      // Observe only the real Main call; preserve the same error for native/pipeline handling.
      if (id === toolId)
        mainErrors.push({
          toolId: id,
          nativeTurnReference: ctx.nativeTurnReference,
          message: error instanceof Error ? error.message : String(error),
        });
      throw error;
    }
    if (id === toolId) {
      responses.push(result);
      await options.afterMain?.(ctx, result);
    }
    return result;
  });
  const emit = (payload: GenerateTextPayload, name: string, operands: unknown, call: string) => {
    const offered = (payload.request.tools ?? []).flatMap((tool) =>
      isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === 'string'
        ? [tool.function.name]
        : [],
    );
    offeredTools.push(offered);
    if (!offered.includes(name))
      throw new Error(
        'TEST controlled provider requested unoffered tool: ' + JSON.stringify({ name, offered }),
      );
    return {
      model: 'controlled-answer',
      text: '',
      finishReason: 'tool_use' as const,
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      toolCalls: [{ id: call, name, arguments: JSON.stringify(operands) }],
    };
  };
  setAtlasTestProvider((payload: GenerateTextPayload) => {
    if (payload.request.taskType === 'research-precheck')
      return {
        model: 'controlled-answer',
        text: JSON.stringify({
          suggestions: [
            {
              domain: 'Fictional setting',
              point: 'Kitchen back-door layout',
              covered: true,
              reason: 'The supplied fictional scene states the layout.',
            },
          ],
        }),
        finishReason: 'stop',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      };
    if (childActive) {
      if (childEmitted)
        throw new Error('TEST configured Atlas step must stop after its single mutation');
      childEmitted = true;
      return emit(payload, toolId, options.childParams ?? params, `ac06-child-${label}`);
    }
    const offered = (payload.request.tools ?? []).flatMap((tool) =>
      isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === 'string'
        ? [tool.function.name]
        : [],
    );
    parentWires.push(
      payload.request.messages.filter((m) => m.role === 'tool').map((m) => m.content),
    );
    const useInspectAtlas = offered.includes('inspect_atlas');
    const neededAtlasTools = [
      toolId,
      ...(options.scene && !useInspectAtlas ? ['atlas_scene_readback'] : []),
      ...(options.capabilities && !useInspectAtlas ? ['atlas_capabilities'] : []),
    ];
    if (parentRound === 1 && !offered.includes(toolId) && offered.includes('discover_tools')) {
      return emit(
        payload,
        'discover_tools',
        { toolIds: neededAtlasTools, includeSchema: true },
        `ac06-discover-${label}`,
      );
    }
    switch (parentRound++) {
      case 0:
        return emit(
          payload,
          'ask_author',
          {
            question: 'Choose the actual author reading scope and approve the exact operation',
            readContextChoices: [
              {
                episodeId: 'episode-a',
                selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
              },
            ],
          },
          `ac06-read-${label}`,
        );
      case 1: {
        const answer = emit(payload, toolId, params, `ac06-parent-${label}`);
        if (options.enablingTotalTokens !== undefined)
          answer.usage = {
            promptTokens: options.enablingTotalTokens - 1,
            completionTokens: 1,
            totalTokens: options.enablingTotalTokens,
          };
        return answer;
      }
      case 2:
        if (options.scene)
          return useInspectAtlas
            ? emit(
                payload,
                'inspect_atlas',
                { mode: 'scene_readback', limit: 100 },
                `ac06-scene-${label}`,
              )
            : emit(payload, 'atlas_scene_readback', { limit: 100 }, `ac06-scene-${label}`);
        if (options.capabilities)
          return useInspectAtlas
            ? emit(
                payload,
                'inspect_atlas',
                { mode: 'capabilities', limit: 100 },
                `ac06-capabilities-${label}`,
              )
            : emit(payload, 'atlas_capabilities', { limit: 100 }, `ac06-capabilities-${label}`);
    }
    if (!presented && offered.includes('present_result')) {
      presented = true;
      return {
        ...emit(
          payload,
          'present_result',
          { awaiting_intent_confirmation: false, summary: 'Consumed actual native result.' },
          `ac06-present-${label}`,
        ),
        text: 'Consumed actual native result.',
      };
    }
    return {
      model: 'controlled-answer',
      text: 'Consumed actual native result.',
      finishReason: 'stop',
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
    };
  });
  // Same external provider seam installed by agentIpc in the full application.
  // This fixture runs the real native host without booting that IPC singleton.
  setGenerateTextFn(async (body, abort) => {
    abort.throwIfAborted();
    return handleGenerateText(generateTextPayloadSchema.parse(body), abort);
  });
  let failure: unknown;
  try {
    await runtime.streamMessage({
      sessionId: session.id,
      content: `Perform exactly ${toolId} ${JSON.stringify(params)}`,
      runPlan: f.runPlan,
      abortSignal: parentAbort.signal,
      sendEvent() {},
    });
  } catch (error) {
    failure = error;
    errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    setAtlasTestProvider(undefined);
    childSpy.mockRestore();
    setExecuteToolFn((id, operands, rpc) => {
      if (!isRecord(operands)) throw new Error('TEST genuine replay operands must be a record');
      return handleToolExecute({ toolId: id, params: operands, ...rpc });
    });
  }
  if (authorFailure) throw authorFailure;
  if (!options.expectedRefusal && failure)
    throw new Error(
      'TEST actual Atlas workflow failed: ' +
        JSON.stringify({
          error: failure instanceof Error ? failure.message : String(failure),
          offeredTools,
          toolResults: session.messages.flatMap((message) => message.toolResults ?? []),
          responses,
        }),
      { cause: failure },
    );
  if (options.expectedRefusal)
    expect(JSON.stringify({ errors, messages: session.messages, mainErrors })).toContain(
      options.expectedRefusal,
    );
  const outputs = session.messages
    .flatMap((message) => message.toolResults ?? [])
    .filter((result) => result.toolName === toolId)
    .map((result) => result.output);
  const output = outputs.at(-1);
  if (!context && childInput?.operation?.toolOccurrence)
    context = {
      projectDir: f.root,
      sessionId: session.id,
      params,
      abort: parentAbort.signal,
      nativeTurnReference: {
        sessionId: childInput.operation.ref.sessionId,
        originalRequestId: childInput.operation.ref.originalRequestId,
        toolOccurrence: childInput.operation.toolOccurrence,
      },
    };
  if (!options.expectedRefusal) {
    expect(childInput).toBeDefined();
    expect(childEmitted).toBe(true);
    expect(output).toBeDefined();
    expect(parentWires.at(-1)).toContain(output);
  }
  return {
    runtime,
    session,
    parentAbort,
    childInput,
    childEmitted,
    context,
    childContext,
    responses,
    output,
    parentWires,
    errors,
    failure,
  };
}
export async function revoke(f: Fixture, sessionId: string) {
  const owner = { projectPath: f.root, sessionId },
    state = await f.host.ports.readNativeWorkbench!(owner);
  if (!state) throw new Error('TEST actual execution state required');
  return f.host.ports.revokeNativeWorkbenchExecution!({
    ...owner,
    expectedRevision: state.revision,
  });
}
export function operationState(f: Fixture) {
  return withNativeReadonlySnapshot(f.root, (tx) => ({
    ...nativeReplayState(f.root),
    outer: tx.allSync<AtlasStoredOuterRow>(
      "SELECT occurrence_key,session_id,tool_id,params_hash,manifest_revision,status,authority_json,result_json,evidence_json FROM closure_pi_occurrences WHERE origin='native-operation-tool' AND tool_id IN ('atlas_edit','atlas_operation') ORDER BY occurrence_key",
    ),
    attempts: tx.allSync<Record<string, unknown>>(
      'SELECT * FROM closure_pi_attempts ORDER BY attempt_id',
    ),
  }));
}
export function lastOperation(f: Fixture) {
  return withNativeReadonlySnapshot(f.root, (tx) => {
    const row = tx.getSync<AtlasStoredOuterRow>(
      "SELECT occurrence_key,session_id,tool_id,params_hash,manifest_revision,status,authority_json,result_json,evidence_json FROM closure_pi_occurrences WHERE origin='native-operation-tool' AND tool_id IN ('atlas_edit','atlas_operation') ORDER BY rowid DESC LIMIT 1",
    );
    if (!row) throw new Error('TEST genuine enclosing Atlas occurrence required');
    const producer = readAtlasOuterProducer(row),
      link = readAtlasLink(JSON.parse(row.evidence_json ?? 'null'));
    const actual = readAtlasInnerTerminalInTx(tx, producer, link);
    return { row, producer, link, actual };
  });
}
export function assertTerminal(f: Fixture, status: 'confirmed' | 'failed-no-effect' | 'unknown') {
  const current = lastOperation(f);
  expect(current.row.status).toBe(status);
  expect(current.actual.status).toBe(status);
  if (status !== 'unknown')
    expect(atlasTerminalSchema.parse(JSON.parse(current.row.evidence_json!)).responseDigest).toBe(
      current.actual.responseDigest,
    );
  return current;
}
export function parsed(output: string | undefined): unknown {
  if (!output) throw new Error('TEST actual SDK tool output required');
  return JSON.parse(output);
}
export async function replay(f: Fixture, context: AtlasAgentToolContext) {
  const rpc = freshRpc(context),
    id = rpc.nativeTurnReference?.toolOccurrence?.toolName;
  if (id !== 'atlas_edit' && id !== 'atlas_operation')
    throw new Error('TEST actual mutation context required');
  const tool = registry.get(id);
  if (!tool) throw new Error('TEST actual builtin missing');
  return tool.execute(tool.parameters.parse(rpc.params), {
    projectPath: rpc.projectDir,
    sessionId: rpc.sessionId,
    abort: rpc.abort,
    nativeTurnReference: rpc.nativeTurnReference,
  });
}
export function requireContext(ctx: AtlasAgentToolContext | undefined) {
  if (!ctx) throw new Error('TEST actual registered Main/remote context required');
  return ctx;
}
export const writeAtlas = (f: Fixture, value: unknown) =>
  writeFileSync(path.join(f.root, 'maps', 'atlas.json'), JSON.stringify(value));
export const generationInput = (baseRevision: number): AtlasOperationAcceptedInput => ({
  kind: 'generate',
  request: request(baseRevision),
});
export async function readyCandidate(
  f: OperationFixture,
  label: string,
  parameters?: GenerationRequest,
) {
  await seedGeneration(f);
  const run = await runOperation(f, label, {
    kind: 'generate',
    request: parameters ?? request((await f.native.read()).revision),
  });
  const actual = assertTerminal(f, 'confirmed').actual.actualResult.outcome;
  expect(actual).toMatchObject({ status: 'settled', candidate: { status: 'ready' } });
  if (
    actual.status !== 'settled' ||
    !('candidate' in actual) ||
    actual.candidate.status !== 'ready'
  )
    throw new Error('TEST genuine ready native computation required');
  expect(run.responses.at(-1)?.effectEvidence).toBeUndefined();
  return { run, actual };
}
export function appliedOperation(f: Fixture) {
  const actual = assertTerminal(f, 'confirmed').actual;
  const outcome = actual.actualResult.outcome;
  expect(outcome).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  if (outcome.status !== 'settled' || !('delivery' in outcome))
    throw new Error('TEST genuine native applied delivery required');
  expect(actual.actualResult.response.effectEvidence).toMatchObject({ applied: true });
  if (actual.original.action.event.kind !== 'command')
    throw new Error('TEST actual native command required');
  const request = actual.original.action.event.request;
  expect(request.kind === 'edit' ? request.command.actor : request.identity.actor).toEqual({
    id: f.native.actorId,
    kind: 'ai',
  });
  return outcome;
}
export async function authorTitle(f: Fixture, label: string, title: string) {
  const w = await f.native.read(),
    params = titleParams(w, title);
  const command = makeAtlasCommand(
    w,
    { projectId: f.projectId, operationId: label, actor: { id: f.native.actorId, kind: 'author' } },
    params.deltas,
  );
  return f.native.execute({ kind: 'edit', command });
}
