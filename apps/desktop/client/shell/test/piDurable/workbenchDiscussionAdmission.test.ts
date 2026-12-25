import { allowPath } from '@closure/shell-core/core/pathGuard';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
// Actual native original intake/tool/entries/claim/child budget; external calls/config/auth wholly mocked.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import type {
  ModelRef,
  PiNativeLiveToolOccurrence,
  PiNativeToolCall,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import {
  workbenchDiscussionRequestSchema,
  type WorkbenchDiscussionRequest,
  type WorkbenchDiscussionPlan,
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
const config = vi.hoisted(() => ({ baseUrl: 'http://owned.invalid' }));
const noProv = vi.hoisted(() => () => {
  throw new Error('unexpected provider');
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: config.baseUrl,
      apiKey: 'offline',
      capability: 'text',
    }),
    handleGenerateText: noProv,
    handleGenerateTextStream: noProv,
  })),
);
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [],
  cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) fn();
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
  config.baseUrl = 'http://owned.invalid';
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const ref = { keyId: 'owned', modelId: 'bounded' };
const planSpec: PiNativeToolSpec = {
  id: 'workbench_plan_discussion',
  description: 'Plan exact readonly discussion',
  parametersJson: { type: 'object' },
};
const dispatchSpec: PiNativeToolSpec = {
  id: 'dispatch_council_member',
  description: 'Dispatch admitted exact member',
  parametersJson: { type: 'object' },
};
const response = (text: string) => ({
  model: ref.modelId,
  text,
  usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
  finishReason: 'stop' as const,
});
it.each([
  'continuing-explicit',
  'explicit',
  'accept',
  'decline',
  'ambiguous-waiter',
  'foreign-excerpt',
  'changed-source',
  'parallel-claim',
  'altered-member',
  'altered-plan',
  'abort',
  'claim-only',
] as const)(
  'native discussion admission %s',
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), 'workbench-discussion-'));
    saveProject(root, createEmptyProjectDocument('Owned discussion'));
    allowPath(root);
    ensureProject({
      name: 'Owned discussion',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    const abort = new AbortController(),
      proposed = deferred(),
      answered = deferred(),
      initial = deferred(),
      releaseInitial = deferred();
    cleanups.push(() => {
      releaseInitial.resolve();
      answered.resolve();
      abort.abort();
    });
    const request: WorkbenchDiscussionRequest = {
      id: 'exact-plan',
      topic: 'Character motive',
      objective: 'Find a contradiction',
      method: 'Independent counterargument',
      round: 1,
      maxRounds: 3,
      members: [
        { id: 'counter', perspective: 'Skeptic', instruction: 'Read only; point to the motive' },
      ],
      basis:
        scenario === 'continuing-explicit' ||
        scenario === 'explicit' ||
        scenario === 'foreign-excerpt'
          ? {
              kind: 'interpreted-current-author-request',
              excerpt:
                scenario === 'explicit' || scenario === 'continuing-explicit'
                  ? 'Ask one skeptical member about the motive.'
                  : 'An old unrelated source said yes.',
              explanation:
                'The current author explicitly requests this exact one-member discussion.',
            }
          : { kind: 'proposal' },
    };
    expect(workbenchDiscussionRequestSchema.safeParse({ ...request, approved: true }).success).toBe(
      false,
    );
    const capture = captureNativeAuthorOperation(
      {
        projectPath: root,
        permissionMode: 'discussion',
        tools: [planSpec, dispatchSpec],
        roleToolCandidates: {},
      },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1000000 }),
    );
    expect(capture).toBeDefined();
    let plan: WorkbenchDiscussionPlan | undefined,
      providerCalls = 0,
      memberCalls = 0,
      claimed = 0,
      attemptedDispatch = false;
    const failures: string[] = [];
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        providerCalls++;
        if (scenario === 'continuing-explicit' && providerCalls === 1) {
          initial.resolve();
          await releaseInitial.promise;
          return response('Original read finished; waiting input stays the same original task.');
        }
        if (
          call.payload.request.messages.some(
            (message) =>
              message.role === 'user' && message.content === 'Exact planned member input.',
          )
        ) {
          memberCalls++;
          return response('Independent actual member answer.');
        }
        const tools = call.payload.request.messages.filter((message) => message.role === 'tool');
        if (!tools.length)
          return {
            ...response('Plan.'),
            finishReason: 'tool_use',
            toolCalls: [{ id: 'plan', name: planSpec.id, arguments: JSON.stringify(request) }],
          };
        if (
          plan &&
          ['interpreted-current-author-request', 'author-candidate'].includes(plan.admission) &&
          !attemptedDispatch
        ) {
          attemptedDispatch = true;
          return {
            ...response('Dispatch the admitted member.'),
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'dispatch',
                name: dispatchSpec.id,
                arguments: JSON.stringify({ plan: plan.ref, memberId: 'counter' }),
              },
            ],
          };
        }
        return response('Final leader answer; no implicit child retry.');
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'owned-discussion-bound',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(host);
    const operation = {
      projectPath: root,
      sessionId: 'R',
      originalRequestId: 'current-genuine-author',
    };
    const occurrence = (call: PiNativeToolCall): PiNativeLiveToolOccurrence => ({
      kind: 'live-tool',
      sourceMessageId: call.sourceMessageId,
      callId: call.callId,
      callIndex: call.callIndex,
      toolName: call.toolName,
    });
    const run = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'R',
        requestId: operation.originalRequestId,
        userContent:
          scenario === 'continuing-explicit'
            ? 'Read only these original notes.'
            : 'Ask one skeptical member about the motive.',
        permissionMode: 'discussion',
        modelRef: ref,
        tools: [planSpec, dispatchSpec],
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 5,
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async (call) => {
        try {
          if (call.toolName === planSpec.id) {
            plan = await host.ports.createNativeDiscussionPlan!({
              operation,
              toolOccurrence: occurrence(call),
              params: call.args as WorkbenchDiscussionRequest,
              resolvedModels: [ref],
              tools: [],
            });
            proposed.resolve();
            if (plan.admission === 'proposed') {
              await answered.promise;
              plan = await host.ports.readNativeDiscussionPlan!({
                projectPath: root,
                sessionId: 'R',
                id: request.id,
              });
            }
            return { output: JSON.stringify(plan) };
          }
          const params = call.args as { plan: WorkbenchDiscussionPlan['ref']; memberId: string };
          if (scenario === 'altered-member') params.memberId = 'foreign';
          if (scenario === 'altered-plan') params.plan = { ...params.plan, sha256: 'b'.repeat(64) };
          const claim = (childSessionId: string) =>
            host.ports.claimNativeDiscussionMember!({
              operation,
              toolOccurrence: occurrence(call),
              params,
              childSessionId,
              childRequestId: `child:${childSessionId}`,
            });
          const claims =
            scenario === 'parallel-claim'
              ? await Promise.allSettled([claim('C'), claim('D')])
              : [await claim('C')];
          const tokens =
            scenario === 'parallel-claim'
              ? claims
                  .filter(
                    (value): value is PromiseFulfilledResult<Awaited<ReturnType<typeof claim>>> =>
                      (value as PromiseSettledResult<unknown>).status === 'fulfilled',
                  )
                  .map((value) => value.value)
              : (claims as Awaited<ReturnType<typeof claim>>[]);
          expect(tokens).toHaveLength(1);
          claimed += tokens.length;
          if (scenario === 'claim-only')
            return { output: 'Durable claimed member deliberately not dispatched.' };
          const child = await host.ports.runNativeChild(
            {
              projectPath: root,
              childSessionId: 'C',
              parentSessionId: 'R',
              requestId: 'child:C',
              role: 'council-member-agent',
              systemPrompt: 'Exact readonly member',
              taskPrompt: 'Exact planned member input.',
              permissionMode: 'discussion',
              tools: [],
              toolCandidates: [],
              resolveTools: async () => [],
              maxRounds: 3,
              discussionClaim: tokens[0],
              abort: abort.signal,
            },
            async () => {
              throw new Error('no child tools');
            },
          );
          if (child.status !== 'completed') throw new Error(JSON.stringify(child));
          await expect(claim('E')).rejects.toThrow();
          return { output: child.content };
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
          proposed.resolve();
          return { output: `Refused: ${failures.at(-1)}`, isError: true };
        }
      },
    );
    void run.catch(() => undefined);
    if (scenario === 'continuing-explicit') {
      await initial.promise;
      const target = await host.ports.readNativeWorkbenchTarget!({
        projectPath: root,
        sessionId: 'R',
      });
      expect(target).toBeDefined();
      await host.ports.sendNativeWorkbenchMessage!({
        id: 'council-supplement',
        target: target!,
        text: 'Ask one skeptical member about the motive.',
      });
      releaseInitial.resolve();
    }
    await Promise.race([
      proposed.promise,
      run.then(() => {
        throw new Error('plan did not reach native boundary');
      }),
    ]);
    expect(memberCalls).toBe(0);
    if (
      scenario === 'accept' ||
      scenario === 'decline' ||
      scenario === 'changed-source' ||
      scenario === 'parallel-claim' ||
      scenario === 'altered-member' ||
      scenario === 'altered-plan' ||
      scenario === 'claim-only'
    ) {
      expect(plan?.admission, failures.join(';')).toBe('proposed');
      await expect(
        host.ports.answerNativeDiscussionPlan!({
          projectPath: root,
          sessionId: 'R',
          plan: plan!.ref,
          questionId: 'workbench-discussion:exact-plan',
          answerId: 'wrong',
          answer: { kind: 'candidate', index: 0, text: 'edited yes' },
        }),
      ).rejects.toThrow('edited-answer');
      plan = await host.ports.answerNativeDiscussionPlan!({
        projectPath: root,
        sessionId: 'R',
        plan: plan!.ref,
        questionId: 'workbench-discussion:exact-plan',
        answerId: 'actual-author',
        answer: {
          kind: 'candidate',
          index: scenario === 'decline' ? 1 : 0,
          text: scenario === 'decline' ? '继续讨论，不派发成员' : '启动这份讨论计划',
        },
      });
      if (scenario === 'changed-source') config.baseUrl = 'http://changed.invalid';
    }
    if (scenario === 'abort') abort.abort();
    answered.resolve();
    const result = await run;
    if (result.status !== (scenario === 'abort' ? 'aborted' : 'completed'))
      throw new Error(JSON.stringify({ result, providerCalls, failures, memberCalls }));
    expect(memberCalls, failures.join(';')).toBe(
      ['continuing-explicit', 'explicit', 'accept', 'parallel-claim'].includes(scenario) ? 1 : 0,
    );
    expect(claimed).toBe(
      ['continuing-explicit', 'explicit', 'accept', 'parallel-claim', 'claim-only'].includes(
        scenario,
      )
        ? 1
        : 0,
    );
    if (scenario === 'foreign-excerpt')
      expect(failures.join()).toContain('current-author-excerpt-mismatch');
    if (scenario === 'changed-source') expect(failures.join()).toContain('selected-source-changed');
    if (scenario === 'continuing-explicit') {
      expect(
        (await host.ports.readNativeWorkbench!({ projectPath: root, sessionId: 'R' }))?.state,
      ).toBe('discussion');
      const raw = JSON.parse(
        await host.ports.readNativeWorkbenchDiscussion!({
          projectPath: root,
          sessionId: 'R',
          ref: { conversationId: plan!.ref.conversationId, entryId: plan!.ref.entryId },
        }),
      );
      expect(raw.data.root.input.text).toBe('Ask one skeptical member about the motive.');
      expect(raw.data.request.basis.kind).toBe('interpreted-current-author-request');
    }
    if (plan) {
      const final = await host.ports.readNativeDiscussionPlan!({
        projectPath: root,
        sessionId: 'R',
        id: request.id,
      });
      expect(final.claimedMemberIds).toHaveLength(claimed);
    }
    if (scenario === 'claim-only') {
      const before = providerCalls;
      await host.close();
      hosts.splice(hosts.indexOf(host), 1);
      const reopened = await openClosureDialogueHost({
        projectPath: root,
        gateway,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
      });
      hosts.push(reopened);
      expect(
        await reopened.ports.readNativeDiscussionPlan!({
          projectPath: root,
          sessionId: 'R',
          id: request.id,
        }),
      ).toMatchObject({ claimedMemberIds: ['counter'] });
      expect(
        await reopened.ports.runNativeChild(
          {
            projectPath: root,
            childSessionId: 'reopened-C',
            parentSessionId: 'R',
            requestId: 'reopened-request',
            role: 'council-member-agent',
            systemPrompt: 'No replay',
            taskPrompt: 'No replay',
            permissionMode: 'discussion',
            tools: [],
            maxRounds: 3,
            discussionClaim: { kind: 'native-discussion-claim' },
            abort: abort.signal,
          },
          async () => {
            throw new Error('no tools');
          },
        ),
      ).toMatchObject({ status: 'error', error: 'workbench-discussion-claim-unavailable' });
      expect(providerCalls).toBe(before);
    }
  },
  30_000,
);
it.each(['explicit-ref', 'last-read'] as const)(
  'three no-outline members use %s material and finish after two reads with maxRounds=1',
  async (materialSource) => {
    const root = mkdtempSync(path.join(tmpdir(), 'council-draft-snapshot-'));
    saveProject(root, createEmptyProjectDocument('Early draft'));
    allowPath(root);
    ensureProject({
      name: 'Early draft',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    const read: PiNativeToolSpec = {
      id: 'query_craft',
      description: 'Read local craft evidence',
      parametersJson: { type: 'object' },
    };
    const chapter: PiNativeToolSpec = {
      id: 'query_story',
      description: 'Requires a real chapter context',
      parametersJson: { type: 'object' },
    };
    const draftRead: PiNativeToolSpec = {
      id: 'workbench_read_draft',
      description: 'Read exact draft',
      parametersJson: { type: 'object' },
    };
    const draftRef = { sessionId: 'R', draftId: 'actual-draft', version: 1 };
    const tools = [planSpec, dispatchSpec, read, chapter, draftRead],
      body = 'First-version draft: the narrator left the key in the locked room.';
    const models = ['a', 'b', 'c'].map((id) => ({ keyId: 'owned', modelId: 'member-' + id }));
    const request: WorkbenchDiscussionRequest = {
      id: 'three-members',
      topic: 'The actual draft',
      objective: 'Find the contradiction',
      method: 'Independent reads',
      round: 1,
      maxRounds: 1,
      ...(materialSource === 'explicit-ref' ? { draftRefs: [draftRef] } : {}),
      members: models.map((_, i) => ({
        id: 'seat-' + i,
        perspective: 'Independent ' + i,
        instruction: 'Read twice then give a signed opinion.',
      })),
      basis: {
        kind: 'interpreted-current-author-request',
        excerpt: 'Ask three members to review this draft.',
        explanation: 'The author requests these independent opinions.',
      },
    };
    let plan: WorkbenchDiscussionPlan | undefined,
      rootCalls = 0;
    const calls = new Map<string, number>(),
      readCalls: string[] = [],
      opinions: string[] = [];
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        const model = call.payload.request.model;
        if (model.startsWith('member-')) {
          expect(JSON.stringify(call.payload.request.messages)).toContain(body);
          expect(JSON.stringify(call.payload.request.messages)).not.toContain(
            'Second-version replacement',
          );
          expect(JSON.stringify(call.payload.request.tools)).not.toContain('query_story');
          const count = (calls.get(model) ?? 0) + 1;
          calls.set(model, count);
          return {
            model,
            text: count < 3 ? '' : 'Signed ' + model + ': the key contradicts the lock.',
            finishReason: count < 3 ? 'tool_use' : 'stop',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            ...(count < 3
              ? {
                  toolCalls: [
                    { id: model + '-read-' + count, name: 'query_craft', arguments: '{}' },
                  ],
                }
              : {}),
          };
        }
        rootCalls++;
        if (materialSource === 'last-read' && rootCalls === 1)
          return {
            ...response('Read the genuine draft.'),
            finishReason: 'tool_use' as const,
            toolCalls: [
              {
                id: 'read-draft',
                name: draftRead.id,
                arguments: JSON.stringify({ ref: draftRef }),
              },
            ],
          };
        const step = rootCalls - (materialSource === 'last-read' ? 1 : 0);
        return {
          ...response(step === 3 ? 'Actual synthesis.' : 'Coordinate.'),
          ...(step === 1
            ? {
                finishReason: 'tool_use' as const,
                toolCalls: [{ id: 'plan', name: planSpec.id, arguments: JSON.stringify(request) }],
              }
            : step === 2
              ? {
                  finishReason: 'tool_use' as const,
                  toolCalls: request.members.map((member) => ({
                    id: member.id,
                    name: dispatchSpec.id,
                    arguments: JSON.stringify({ plan: plan!.ref, memberId: member.id }),
                  })),
                }
              : {}),
        };
      },
    });
    for (const model of [ref, ...models])
      gateway.setModelHardLimits(model.keyId, model.modelId, {
        version: 1,
        provenance: 'owned-draft-test',
        contextWindow: 32768,
        maxOutputTokens: 4096,
      });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1 }) },
    });
    hosts.push(host);
    const operation = { projectPath: root, sessionId: 'R', originalRequestId: 'draft-discussion' };
    const capture = captureNativeAuthorOperation(
      { projectPath: root, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1 }),
    );
    let seeded = false;
    const result = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'R',
        requestId: operation.originalRequestId,
        userContent: 'Ask three members to review this draft.',
        permissionMode: 'discussion',
        modelRef: ref,
        tools,
        operationCapture: capture,
        maxRounds: 1,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        const occurrence: PiNativeLiveToolOccurrence = {
          kind: 'live-tool',
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        };
        const draft = {
          id: 'actual-draft',
          title: 'Locked room',
          body,
          status: 'candidate' as const,
          discussionRefs: [],
          excluded: false,
          deleted: false,
        };
        if (!seeded) {
          await host.ports.writeNativeWorkbenchDraft!({
            projectPath: root,
            sessionId: 'R',
            expectedVersion: 0,
            draft,
          });
          seeded = true;
        }
        if (call.toolName === draftRead.id)
          return {
            output: JSON.stringify(
              await host.ports.readNativeWorkbenchDraft!({
                projectPath: root,
                sessionId: 'R',
                ref: draftRef,
              }),
            ),
          };
        if (call.toolName === planSpec.id) {
          plan = await host.ports.createNativeDiscussionPlan!({
            operation,
            toolOccurrence: occurrence,
            params: request,
            resolvedModels: models,
            tools: [read, chapter],
          });
          expect(plan.materials).toMatchObject([
            {
              ref: draftRef,
              title: draft.title,
              body,
              sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
            },
          ]);
          expect(plan.readTools).toEqual(['query_craft']);
          await host.ports.writeNativeWorkbenchDraft!({
            projectPath: root,
            sessionId: 'R',
            expectedVersion: 1,
            draft: { ...draft, body: 'Second-version replacement' },
          });
          return { output: JSON.stringify(plan) };
        }
        const params = call.args as { plan: WorkbenchDiscussionPlan['ref']; memberId: string };
        const claim = await host.ports.claimNativeDiscussionMember!({
          operation,
          toolOccurrence: occurrence,
          params,
          childSessionId: params.memberId,
          childRequestId: params.memberId + '-request',
        });
        const child = await host.ports.runNativeChild(
          {
            projectPath: root,
            parentSessionId: 'R',
            childSessionId: params.memberId,
            requestId: params.memberId + '-request',
            role: 'council-member-agent',
            systemPrompt: 'Give an independent opinion.',
            taskPrompt: 'Evaluate the actual supplied draft.',
            permissionMode: 'discussion',
            tools: [read],
            toolCandidates: [read],
            resolveTools: async () => [read],
            maxRounds: 1,
            discussionClaim: claim,
            abort: new AbortController().signal,
          },
          async (childCall) => {
            readCalls.push(params.memberId + ':' + childCall.toolName);
            return { output: 'Actual local craft evidence.' };
          },
        );
        expect(child.status, JSON.stringify(child)).toBe('completed');
        if (child.status === 'completed') opinions.push(child.content);
        return { output: JSON.stringify(child) };
      },
    );
    expect(result.status, JSON.stringify(result)).toBe('completed');
    expect([...calls.values()]).toEqual([3, 3, 3]);
    expect(readCalls).toHaveLength(6);
    expect(opinions).toHaveLength(3);
    expect(
      (
        await host.ports.readNativeDiscussionPlan!({
          projectPath: root,
          sessionId: 'R',
          id: request.id,
        })
      ).claimedMemberIds,
    ).toEqual(request.members.map((member) => member.id));
  },
);
