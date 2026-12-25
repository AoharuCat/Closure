import { allowPath } from '@closure/shell-core/core/pathGuard';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
// Actual fresh WorkflowRuntime + builtin planner/dispatcher + native claims/child. Providers/config/auth mocked.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  registerBuiltinTools,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import type {
  WorkbenchDiscussionPlan,
  WorkbenchDiscussionRequest,
} from '../../../../../../packages/shared-contracts/src/contracts/workbench-discussion';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveSummaryModel: () => null,
    resolveModel: () => ({
      keyId: 'owned',
      modelId: 'bounded',
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  setTaskSlotResolver(undefined);
  setExecuteToolFn(undefined);
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
});
it.each(['explicit', 'accept', 'decline', 'new-round'] as const)(
  'ordinary builtin council %s uses exact native plan and original budget',
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), 'workbench-council-runtime-'));
    saveProject(root, createEmptyProjectDocument('Owned runtime council'));
    allowPath(root);
    ensureProject({
      name: 'Owned runtime council',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    _setAuthorProfilePathForTest(path.join(root, 'owned-profile.md'));
    mkdirSync(path.join(root, 'chapters'));
    writeFileSync(path.join(root, 'chapters/owned.md'), 'Real readonly source chapter.');
    setExecuteToolFn(async (id, params, ctx) => {
      if (id !== 'query_craft') throw new Error(`unexpected effect ${id}`);
      return { title: 'query_craft', output: 'Local readonly craft evidence.' };
    });
    registerBuiltinTools();
    setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
    let params: WorkbenchDiscussionRequest = {
      id: 'ordinary-plan',
      topic: 'Motive',
      objective: 'Find the inconsistency',
      method: 'One independent skeptical view',
      round: 1,
      maxRounds: 2,
      members: [
        { id: 'skeptic', perspective: 'Skeptic', instruction: 'Read only; give one reason' },
      ],
      basis:
        scenario === 'explicit' || scenario === 'new-round'
          ? {
              kind: 'interpreted-current-author-request',
              excerpt: 'Ask one skeptic about the motive.',
              explanation: 'Current author requests exactly one member.',
            }
          : { kind: 'proposal' },
    };
    let rootCalls = 0,
      memberCalls = 0,
      rootStep = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        const messages = call.payload.request.messages;
        if (
          messages.some(
            (message) =>
              message.role === 'user' &&
              typeof message.content === 'string' &&
              message.content.includes('**council-member-agent**'),
          )
        ) {
          memberCalls++;
          if (scenario === 'accept' && memberCalls === 1)
            return {
              model: 'bounded',
              text: 'Read exact source.',
              finishReason: 'tool_use',
              usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
              toolCalls: [
                {
                  id: 'reader',
                  name: 'query_craft',
                  arguments: JSON.stringify({ query: 'motive' }),
                },
              ],
            };
          return {
            model: 'bounded',
            text: '方向：motivation\n理由：independent skeptical reason',
            finishReason: 'stop',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          };
        }
        rootCalls++;
        rootStep++;
        if (rootStep === 1)
          return {
            model: 'bounded',
            text: 'Form exact plan.',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              { id: 'plan', name: 'workbench_plan_discussion', arguments: JSON.stringify(params) },
            ],
          };
        const planResult = messages
          .filter(
            (message) =>
              message.role === 'tool' &&
              typeof message.content === 'string' &&
              message.content.includes('"admission"'),
          )
          .at(-1);
        const plan =
          planResult &&
          (JSON.parse(planResult.content as string) as WorkbenchDiscussionPlan | undefined);
        if (
          rootStep === 2 &&
          plan &&
          [
            'interpreted-current-author-request',
            'author-candidate',
            'author-child-round-action',
          ].includes(plan.admission)
        )
          return {
            model: 'bounded',
            text: 'Dispatch the frozen member.',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: 'member',
                name: 'dispatch_council_member',
                arguments: JSON.stringify({ plan: plan.ref, memberId: 'skeptic' }),
              },
            ],
          };
        return {
          model: 'bounded',
          text: 'Leader actual synthesis.',
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'owned-council-runtime',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(host);
    const runtime = createWorkflowRuntime({
      nativeDialogue: {
        ...host.ports,
        captureNativeAuthorOperation: (input) =>
          captureNativeAuthorOperation(input, { planId: 'owned' }, () => ({
            ceilingTokens: 1000000,
          })),
      },
      generate: async () => {
        throw new Error('no second model executor');
      },
    });
    const session = runtime.createSession({
      agentName: 'owned-author',
      projectPath: root,
      mode: 'discussion',
      creationMode: true,
    });
    const abort = new AbortController();
    aborts.push(abort);
    let failure: unknown;
    const run = runtime.streamMessage({
      sessionId: session.id,
      content: 'Ask one skeptic about the motive.',
      runPlan: { planId: 'owned' },
      abortSignal: abort.signal,
      sendEvent: () => undefined,
    });
    void run.catch((error) => {
      failure = error;
    });
    if (scenario !== 'explicit' && scenario !== 'new-round') {
      await vi.waitFor(
        () => {
          if (failure) throw failure;
          expect(runtime.listPendingQuestions(session.id)).toHaveLength(1);
        },
        { timeout: 5000 },
      );
      const question = runtime.listPendingQuestions(session.id)[0];
      expect(question.discussionPlan).toBeDefined();
      expect(memberCalls).toBe(0);
      expect(rootCalls).toBe(1);
      const index = scenario === 'accept' ? 0 : 1;
      const text = question.candidates![index].headline;
      await host.ports.answerNativeDiscussionPlan!({
        projectPath: root,
        sessionId: session.id,
        plan: question.discussionPlan!,
        questionId: question.questionId,
        answerId: 'actual-candidate',
        answer: { kind: 'candidate', index, text },
      });
      await runtime.resolveQuestion(session.id, question.questionId, {
        kind: 'candidate',
        index,
        text,
      });
    }
    // A plain synthesis in creation mode triggers one actual native follow-up.
    // It must retain the original operation instead of recapturing the repair request.
    await run;
    expect(memberCalls).toBe(scenario === 'decline' ? 0 : scenario === 'accept' ? 2 : 1);
    expect(rootCalls).toBe(scenario === 'decline' ? 3 : 4);
    if (scenario === 'new-round') {
      const oldChild = runtime.getSession(session.id)!.children[0];
      expect(oldChild).toBeTruthy();
      const target = await host.ports.readNativeWorkbenchChildRoundTarget!({
        projectPath: root,
        parentSessionId: session.id,
        sessionId: oldChild,
      });
      const oldView = await host.ports.readNativeWorkbenchTaskView!({
        projectPath: root,
        parentSessionId: session.id,
        sessionId: oldChild,
      });
      expect(oldView.status).toBe('ok');
      params = {
        ...params,
        id: 'explicit-next-round',
        members: [{ ...params.members[0], continueFrom: target }],
        basis: { kind: 'current-author-child-round-action' },
      };
      rootStep = 0;
      expect(
        await host.ports.readNativeWorkbenchChildRoundAction!({
          projectPath: root,
          sessionId: session.id,
          actionId: 'owned-ui-action',
        }),
      ).toMatchObject({ state: 'unknown', requestId: 'workbench-child-round:owned-ui-action' });
      await runtime.streamMessage({
        sessionId: session.id,
        content: 'Start one more readonly round on that exact completed child.',
        childRoundTarget: target,
        childRoundActionId: 'owned-ui-action',
        runPlan: { planId: 'owned' },
        abortSignal: abort.signal,
        sendEvent: () => undefined,
      });
      expect(memberCalls).toBe(2);
      expect(rootCalls).toBe(8);
      const children = runtime.getSession(session.id)!.children;
      expect(children).toHaveLength(2);
      expect(children[1]).not.toBe(oldChild);
      const next = await host.ports.readNativeWorkbenchTaskView!({
        projectPath: root,
        parentSessionId: session.id,
        sessionId: children[1],
      });
      if (next.status !== 'ok') throw new Error(JSON.stringify(next));
      expect(next.view.current.status).toBe('unavailable');
      expect(next.view.usage).toMatchObject({ status: 'available', value: { calls: 1 } });
      if (next.view.boundary.status !== 'available') throw new Error('missing native boundary');
      expect(next.view.ancestry.at(-1)?.sessionId).toBe(children[1]);
      expect(next.view.boundary.value.sourceConstraints).toMatchObject({
        status: 'available',
        value: [
          {
            kind: 'context-continuation',
            target,
            ancestry: [{ sessionId: session.id }, { sessionId: oldChild }],
            authorities: [
              { nativePermissions: ['discussion'] },
              { nativePermissions: ['discussion'] },
            ],
          },
        ],
      });
      const oldAgain = await host.ports.readNativeWorkbenchChildRoundTarget!({
        projectPath: root,
        parentSessionId: session.id,
        sessionId: oldChild,
      });
      expect(oldAgain).toEqual(target);
      const receipt = await host.ports.readNativeWorkbenchChildRoundAction!({
        projectPath: root,
        sessionId: session.id,
        actionId: 'owned-ui-action',
      });
      expect(receipt).toMatchObject({
        state: 'completed',
        target,
        children: [{ sessionId: children[1], state: 'bound' }],
      });
      const count = memberCalls;
      await runtime.streamMessage({
        sessionId: session.id,
        content: 'Start one more readonly round on that exact completed child.',
        childRoundTarget: target,
        childRoundActionId: 'owned-ui-action',
        runPlan: { planId: 'owned' },
        abortSignal: abort.signal,
        sendEvent: () => undefined,
      });
      expect(memberCalls).toBe(count);
      expect(runtime.getSession(session.id)!.children).toHaveLength(2);
      await expect(
        runtime.streamMessage({
          sessionId: session.id,
          content: 'Different payload under the old identity.',
          childRoundTarget: target,
          childRoundActionId: 'owned-ui-action',
          runPlan: { planId: 'owned' },
          abortSignal: abort.signal,
          sendEvent: () => undefined,
        }),
      ).rejects.toThrow('action-content-conflict');
      expect(memberCalls).toBe(count);
    }
    const messages = runtime.getSession(session.id)!.messages;
    const dispatch = messages.filter(
      (message) => message.role === 'tool' && message.content.includes('成员未完成'),
    );
    expect(dispatch).toHaveLength(0);
    const plan = await host.ports.readNativeDiscussionPlan!({
      projectPath: root,
      sessionId: session.id,
      id: params.id,
    });
    if (scenario === 'accept') {
      const raw = JSON.parse(
        await host.ports.readNativeWorkbenchDiscussion!({
          projectPath: root,
          sessionId: session.id,
          ref: { conversationId: plan.ref.conversationId, entryId: plan.ref.entryId },
        }),
      );
      const receipts = await host.ports.readNativeOperationSourceReceipts!({
        operation: raw.data.operation,
      });
      expect(receipts).toHaveLength(0);
    }
    expect(plan.claimedMemberIds).toEqual(scenario === 'decline' ? [] : ['skeptic']);
  },
  30_000,
);
