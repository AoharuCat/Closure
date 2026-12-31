import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type {
  ModelRef,
  PiNativeOperationRef,
  TextGenerationResponse,
} from '@closure/shared-contracts';
const LEADER_REF: ModelRef = { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' };
const DIRECTOR_REF: ModelRef = { keyId: 'key_001', modelId: 'gemini-4-hydrogen-xhigh' };
const REVIEWER_REF: ModelRef = { keyId: 'key_001', modelId: 'gemini-4-neon-high' };
const HTTP_LEADER_REF: ModelRef = { keyId: 'http-key', modelId: 'http-leader' };
const HTTP_DIRECTOR_REF: ModelRef = { keyId: 'http-key', modelId: 'http-director' };
const resolverState = vi.hoisted(() => ({
  current: undefined as
    | ((
        ref: ModelRef,
      ) => ReturnType<typeof import('./finiteModelResolver').finiteHttpModelResolver> extends (
        ref: ModelRef,
      ) => infer R
        ? R
        : never)
    | undefined,
}));

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => {
      if (!resolverState.current)
        throw new Error(`unexpected resolveModel(${ref.keyId}/${ref.modelId})`);
      return resolverState.current(ref);
    },
    handleGenerateText: async (): Promise<never> => {
      throw new Error('offline fixture gateway required');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('offline fixture gateway required');
    },
  })),
);

import { setTaskSlotResolver } from '@closure/desktop-agent';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createNativeOwnerReadSelectors } from '../../main/runtime/piDurable/dialogueHost/readSelectors/createOwnerReadSelectors';
import {
  originalThinkingControl,
  type NativeTurnControls,
} from '../../main/runtime/piDurable/dialogueHost/types/internalHostState';
import { adjudicateNativeAuthorityInTx } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { isTerminatedExternalChapterAttempt } from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { THREE_TOOL_ERROR_ROUNDS } from '@closure/pi-runtime-host/runtime/piDurable/toolErrorRounds';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';

const hosts: ClosureDialogueHost[] = [];
const cleanups: Array<() => void> = [];
const projects: string[] = [];

afterEach(async () => {
  setTaskSlotResolver(undefined);
  resolverState.current = undefined;
  while (hosts.length) await hosts.pop()!.close();
  while (cleanups.length) cleanups.pop()!();
  for (const dir of projects.splice(0)) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

function createCliHostProject() {
  const projectPath = mkdtempSync(join(tmpdir(), 'owner-read-unanswered-chapter-'));
  projects.push(projectPath);
  allowPath(projectPath);
  saveProject(projectPath, createEmptyProjectDocument('Unanswered Chapter Root Fixture'));
  return projectPath;
}

describe('ownerReadSelectors unanswered chapter-chain local root (write_chapter + Antigravity CLI)', () => {
  it('admits brief-reviewer-node, downstream steps, and resume after director-agent ends unanswered under Antigravity CLI, while rejecting unauthorized/forged/aborted callers fail-closed', async () => {
    const projectPath = createCliHostProject();
    const baseResolver = finiteHttpModelResolver([LEADER_REF, DIRECTOR_REF, REVIEWER_REF]);
    const resolveCliModel = (ref: ModelRef) => ({
      ...baseResolver(ref),
      protocol: 'antigravity-cli' as const,
      cliExecutable: 'finite-no-process-agy',
    });
    resolverState.current = resolveCliModel;
    setTaskSlotResolver((slot) => (slot === 'dispatch' ? DIRECTOR_REF : REVIEWER_REF));

    let leaderCalls = 0;
    let directorCalls = 0;
    let reviewerCalls = 0;
    let writerCalls = 0;
    let routeCalls = 0;

    cleanups.push(
      registerCliProviderAdapter({
        protocol: 'antigravity-cli',
        capabilities: {
          text: true,
          closureTools: true,
          streaming: true,
          structuredOutput: false,
          vision: false,
          toolIsolation: 'verified',
          dynamicTools: 'next-turn',
          roundLimit: 'provider',
          usage: 'turn',
          exactResume: false,
        },
        discover: async () => ({
          protocol: 'antigravity-cli',
          status: 'ready',
          checkedAt: 1,
          models: [],
        }),
        runTurn: async (input, callbacks) => {
          if (input.mode === 'text-only') {
            const promptText = JSON.stringify(input);
            if (promptText.includes('brief-reviewer')) {
              reviewerCalls++;
              callbacks.onVisibleRound(`reviewer-round-${reviewerCalls}`);
              return {
                text: JSON.stringify({
                  verdict: 'pass',
                  summary: 'Plan approved after director skip.',
                  findings: [],
                }),
                usageComplete: false,
              };
            }
            if (promptText.includes('draft-writer')) {
              writerCalls++;
              callbacks.onVisibleRound(`writer-round-${writerCalls}`);
              return {
                text: JSON.stringify({ title: 'Chapter 3', text: 'Draft body.', wordCount: 12 }),
                usageComplete: false,
              };
            }
            routeCalls++;
            callbacks.onVisibleRound(`route-round-${routeCalls}`);
            return {
              text: JSON.stringify({ decision: 'accept_as_truth', reason: 'All clear.' }),
              usageComplete: false,
            };
          }

          if (input.tools.some((tool) => tool.id === 'write_chapter')) {
            leaderCalls++;
            callbacks.onVisibleRound('leader-write-chapter');
            await callbacks.onAssistant({
              id: 'leader-write-chapter-call',
              boundary: 'assistant-round',
              text: '',
              toolCalls: [
                {
                  id: 'write-chapter-call-1',
                  name: 'write_chapter',
                  arguments: { episodeId: 'ep-3' },
                },
              ],
            });
            return { text: 'Chapter 3 workflow finished.', usageComplete: false };
          }

          // director-agent: 3 consecutive failing tool rounds -> domain-wait unanswered
          directorCalls++;
          for (let round = 1; round <= 3; round++) {
            callbacks.onVisibleRound(`director-error-round-${round}`);
            await callbacks.onAssistant({
              id: `director-batch-${round}`,
              boundary: 'assistant-round',
              text: '',
              toolCalls: [
                {
                  id: `dir-tool-${round}`,
                  name: 'chapter_read',
                  arguments: { chapterId: `missing-${round}` },
                },
              ],
            });
          }
          await new Promise<never>((_resolve, reject) => {
            if (input.signal.aborted) reject(input.signal.reason);
            else
              input.signal.addEventListener('abort', () => reject(input.signal.reason), {
                once: true,
              });
          });
          throw new Error('unreachable');
        },
      }),
    );

    const gateway = createGatewayModels({
      gatewayDispatch: async (): Promise<TextGenerationResponse> => {
        throw new Error('CLI fixture should not hit HTTP gateway');
      },
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: resolveCliModel,
      qualifyExternalTurn: () => undefined,
      resolveExternalTurnMode: (_ref, tools) => (tools ? 'closure-tools' : 'text-only'),
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 8_000_000 }) },
    });
    hosts.push(host);

    const leaderSessionId = `leader-${randomUUID()}`;
    const leaderRequestId = `turn:${leaderSessionId}:${randomUUID()}`;
    const directorSessionId = `director-${randomUUID()}`;
    const directorRequestId = `child:${directorSessionId}`;
    const capture = captureNativeOperation(
      {
        projectPath,
        roles: {
          director: {
            slot: 'dispatch',
            toolCandidates: [
              {
                id: 'chapter_read',
                description: 'Read chapter',
                parametersJson: {
                  type: 'object',
                  properties: { chapterId: { type: 'string' } },
                  additionalProperties: false,
                },
              },
            ],
            permissionMode: 'discussion',
            maxRounds: 30,
          },
          'plan-review': {
            slot: 'plan-review',
            toolCandidates: [],
            permissionMode: 'discussion',
            maxRounds: 30,
          },
          'writer-draft': {
            slot: 'writer-draft',
            toolCandidates: [],
            permissionMode: 'discussion',
            maxRounds: 50,
          },
          'route-judge': {
            slot: 'route-judge',
            toolCandidates: [],
            permissionMode: 'discussion',
            maxRounds: 30,
          },
        },
        runPlan: { planId: 'ordinary-default-v1' },
      },
      () => ({ ceilingTokens: 8_000_000 }),
    );

    let boundDirectorOp: PiNativeOperationRef | undefined;
    let briefReviewerResult: { content: string } | undefined;
    let writerResult: { content: string } | undefined;
    let routeResult: { content: string } | undefined;
    let callbackError: unknown;

    const leaderOutcome = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: leaderSessionId,
        requestId: leaderRequestId,
        modelRef: LEADER_REF,
        operationCapture: capture,
        userContent: 'Write chapter 3 now.',
        tools: [
          {
            id: 'write_chapter',
            description: 'Run 23-step chapter pipeline',
            parametersJson: {
              type: 'object',
              properties: { episodeId: { type: 'string' } },
              additionalProperties: false,
            },
          },
        ],
        permissionMode: 'discussion',
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        try {
          const occurrence = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId!,
            callId: call.callId,
            callIndex: call.callIndex!,
            toolName: call.toolName,
          };
          const executionKey = `chapter:${leaderSessionId}:leaf:${occurrence.sourceMessageId}:${occurrence.callIndex}:${occurrence.callId}`;

          // 1. Optional director-agent binds localRoot=true and fails with 3 consecutive tool errors -> submission 'unanswered', attempt 'unknown'
          const directorOutcome = await host.ports.runNativeChild(
            {
              projectPath,
              parentSessionId: leaderSessionId,
              childSessionId: directorSessionId,
              requestId: directorRequestId,
              role: 'director-agent',
              permissionMode: 'discussion',
              systemPrompt: 'Director prompt.',
              taskPrompt: 'Plan chapter 3.',
              tools: [
                {
                  id: 'chapter_read',
                  description: 'Read chapter',
                  parametersJson: {
                    type: 'object',
                    properties: { chapterId: { type: 'string' } },
                    additionalProperties: false,
                  },
                },
              ],
              toolErrorPolicy: THREE_TOOL_ERROR_ROUNDS,
              maxRounds: 30,
              abort: new AbortController().signal,
              operation: {
                ref: {
                  projectPath,
                  sessionId: leaderSessionId,
                  originalRequestId: leaderRequestId,
                },
                role: 'director',
                source: 'chapter-chain',
                invocationKey: executionKey,
                attempt: 1,
                toolOccurrence: occurrence,
                localRoot: true,
                onOperationBound: (ref) => {
                  boundDirectorOp = ref;
                },
              },
            },
            async () => ({ output: 'Error: chapter not found', isError: true }),
          );
          expect(directorOutcome).toEqual({
            status: 'error',
            error: 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds',
          });
          expect(boundDirectorOp).toEqual({
            projectPath,
            sessionId: directorSessionId,
            originalRequestId: directorRequestId,
          });

          // Verify raw SQLite state mirrors qa-u4-final: submission='unanswered', attempt='unknown'
          const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
            readonly: true,
          });
          try {
            const map = db
              .prepare('SELECT conversation_id FROM closure_pi_session_map WHERE business_id = ?')
              .get(directorSessionId) as { conversation_id: string };
            const sub = db
              .prepare(
                'SELECT status FROM submissions WHERE conversation_id = ? AND request_id = ?',
              )
              .get(Number(map.conversation_id), directorRequestId) as {
              status: string;
            };
            const att = db
              .prepare('SELECT status FROM closure_pi_attempts WHERE conversation_id = ?')
              .get(map.conversation_id) as { status: string };
            expect(sub.status).toBe('unanswered');
            expect(att.status).toBe('unknown');
          } finally {
            db.close();
          }

          // 2. Step 2: brief-reviewer-node one-shot against boundDirectorOp (local=true, no toolOccurrence) MUST succeed
          briefReviewerResult = await host.ports.runNativeOperationOneShot!({
            operation: boundDirectorOp!,
            source: 'chapter-chain',
            invocationKey: `chain:${executionKey}:node:brief-reviewer-node:revision:1:node:brief-reviewer-node:brief-reviewer-agent:revision:0`,
            attempt: 1,
            role: 'plan-review',
            systemPrompt: 'Brief reviewer.',
            userContent: 'brief-reviewer check chapter 3',
          });
          expect(JSON.parse(briefReviewerResult.content)).toMatchObject({ verdict: 'pass' });

          // 3. Downstream steps (draft-writer + route-judge) MUST also succeed
          writerResult = await host.ports.runNativeOperationOneShot!({
            operation: boundDirectorOp!,
            source: 'chapter-chain',
            invocationKey: `chain:${executionKey}:node:draft-writer-agent:revision:1:node:draft-writer-agent:draft-writer-agent:revision:0`,
            attempt: 1,
            role: 'writer-draft',
            systemPrompt: 'Draft writer.',
            userContent: 'draft-writer write chapter 3',
          });
          expect(JSON.parse(writerResult.content)).toMatchObject({ title: 'Chapter 3' });

          routeResult = await host.ports.runNativeOperationOneShot!({
            operation: boundDirectorOp!,
            source: 'chapter-chain',
            invocationKey: `chain:${executionKey}:node:route-agent:revision:1:node:route-agent:route-agent:revision:0`,
            attempt: 1,
            role: 'route-judge',
            systemPrompt: 'Route judge.',
            userContent: 'route-agent judge chapter 3',
          });
          expect(JSON.parse(routeResult.content)).toMatchObject({ decision: 'accept_as_truth' });

          // 3b. Native chapter checkpoint persist + read directly against unanswered boundDirectorOp MUST succeed
          const checkpointSnapshot = {
            runId: 'unanswered-root-checkpoint-run',
            projectPath,
            status: 'paused',
            currentNodeId: 'brief-reviewer-node',
            completedNodes: ['brief-reviewer-node'],
            pendingNodes: ['draft-writer-agent'],
            artifacts: {
              native_chapter_operation: {
                source: 'chapter-chain',
                invocationKey: executionKey,
                attempt: 1,
                local: true,
                operation: boundDirectorOp!,
              },
              native_chain_execution: {
                version: 1,
                projectPath,
                parentSessionId: leaderSessionId,
                executionKey,
                nodes: { 'brief-reviewer-node': { attempt: 1, completed: true } },
                loops: {},
              },
            },
            review: null,
            archive: null,
            delivery: null,
            feedback: null,
          };
          const persistedCheckpoint = await host.ports.persistNativeChapterCheckpoint!({
            projectPath,
            parentSessionId: leaderSessionId,
            operation: boundDirectorOp!,
            snapshot: checkpointSnapshot,
          });
          expect(persistedCheckpoint.runId).toBe('unanswered-root-checkpoint-run');
          const readLiveCheckpoint = await host.ports.readNativeChapterCheckpoint!({
            projectPath,
            parentSessionId: leaderSessionId,
            expectedRunId: 'unanswered-root-checkpoint-run',
          });
          expect(readLiveCheckpoint?.ref).toEqual(persistedCheckpoint);
          expect(readLiveCheckpoint?.snapshot).toEqual(checkpointSnapshot);

          // 4. Negative fail-closed: raw runNativeOneShot WITHOUT configuredRoleWitness against the unanswered director child MUST be rejected
          await expect(
            host.ports.runNativeOneShot({
              projectPath,
              source: 'adhoc-test',
              invocationKey: 'raw-unqualified-call',
              attempt: 1,
              modelRef: DIRECTOR_REF,
              systemPrompt: 'Sneaky',
              userContent: 'Bypass attempt',
              origin: { sessionId: directorSessionId, originalRequestId: directorRequestId },
            }),
          ).rejects.toThrow('native-one-shot-original-submission-unavailable');

          return { output: 'Chapter 3 completed.' };
        } catch (err) {
          callbackError = err;
          throw err;
        }
      },
    );

    if (callbackError) throw callbackError;
    expect(leaderOutcome.status).toBe('completed');
    expect(leaderCalls).toBe(1);
    expect(directorCalls).toBe(1);
    expect(reviewerCalls).toBe(1);
    expect(writerCalls).toBe(1);
    expect(routeCalls).toBe(1);

    // 5. Post-turn resume (parent submission now 'done'): downstream one-shot & checkpoint read against boundDirectorOp MUST still succeed
    const readPostTurnCheckpoint = await host.ports.readNativeChapterCheckpoint!({
      projectPath,
      parentSessionId: leaderSessionId,
      expectedRunId: 'unanswered-root-checkpoint-run',
    });
    expect(readPostTurnCheckpoint?.ref.runId).toBe('unanswered-root-checkpoint-run');
    const resumedResult = await host.ports.runNativeOperationOneShot!({
      operation: boundDirectorOp!,
      source: 'chapter-chain',
      invocationKey: `chain:resume:node:route-agent:revision:2`,
      attempt: 1,
      role: 'route-judge',
      systemPrompt: 'Route judge resumed.',
      userContent: 'route-agent resumed call',
    });
    expect(JSON.parse(resumedResult.content)).toMatchObject({ decision: 'accept_as_truth' });

    // 6. Crashed parent resume (parent submission flipped to 'unanswered' under CLI with terminal uncancelled generation) MUST succeed
    const dbPath = join(projectPath, '.closure/runtime/pi-durable.sqlite');
    {
      const db = new Database(dbPath);
      try {
        const leaderMap = db
          .prepare('SELECT conversation_id FROM closure_pi_session_map WHERE business_id = ?')
          .get(leaderSessionId) as { conversation_id: string };
        const leaderSub = db
          .prepare(
            'SELECT id, record FROM submissions WHERE conversation_id = ? AND request_id = ?',
          )
          .get(Number(leaderMap.conversation_id), leaderRequestId) as {
          id: number;
          record: string;
        };
        const parsed = JSON.parse(leaderSub.record) as Record<string, unknown>;
        delete parsed.answer;
        parsed.status = 'unanswered';
        db.prepare("UPDATE submissions SET status = 'unanswered', record = ? WHERE id = ?").run(
          JSON.stringify(parsed),
          leaderSub.id,
        );
        // Strip cliNativeCompletion from leader attempt to simulate crash before completion
        const leaderAtt = db
          .prepare(
            'SELECT attempt_id, outcome_json FROM closure_pi_attempts WHERE conversation_id = ?',
          )
          .get(leaderMap.conversation_id) as { attempt_id: string; outcome_json: string };
        const attOutcome = JSON.parse(leaderAtt.outcome_json) as Record<string, unknown>;
        delete attOutcome.cliNativeCompletion;
        delete attOutcome.cliProviderCompletion;
        db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
          JSON.stringify(attOutcome),
          leaderAtt.attempt_id,
        );
      } finally {
        db.close();
      }
    }
    const crashedParentResume = await host.ports.runNativeOperationOneShot!({
      operation: boundDirectorOp!,
      source: 'chapter-chain',
      invocationKey: `chain:crashed-parent-resume:node:route-agent:revision:3`,
      attempt: 1,
      role: 'route-judge',
      systemPrompt: 'Route judge crashed parent resume.',
      userContent: 'route-agent crashed parent call',
    });
    expect(JSON.parse(crashedParentResume.content)).toMatchObject({ decision: 'accept_as_truth' });

    // 7. Fail-closed mutations against the unanswered director child MUST be rejected
    const db = new Database(dbPath);
    const directorMap = db
      .prepare('SELECT conversation_id FROM closure_pi_session_map WHERE business_id = ?')
      .get(directorSessionId) as { conversation_id: string };
    const directorConvNum = Number(directorMap.conversation_id);
    const savedTasks = db
      .prepare('SELECT id, record FROM tasks WHERE conversation_id = ?')
      .all(directorConvNum) as Array<{ id: number; record: string }>;
    const savedBinding = db
      .prepare(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      )
      .get(directorMap.conversation_id, directorRequestId) as { binding_json: string };
    const savedAuth = db
      .prepare(
        "SELECT revisions_json FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?",
      )
      .get(directorMap.conversation_id) as { revisions_json: string };
    const savedAttempts = db
      .prepare('SELECT attempt_id, status FROM closure_pi_attempts WHERE conversation_id = ?')
      .all(directorMap.conversation_id) as Array<{ attempt_id: string; status: string }>;
    try {
      // 7a. Aborted task on director child -> rejected fail-closed
      const firstTask = JSON.parse(savedTasks[0].record) as Record<string, unknown>;
      db.prepare('UPDATE tasks SET record = ? WHERE id = ?').run(
        JSON.stringify({ ...firstTask, abortRequested: true }),
        savedTasks[0].id,
      );
      await expect(
        host.ports.runNativeOperationOneShot!({
          operation: boundDirectorOp!,
          source: 'chapter-chain',
          invocationKey: 'chain:neg-aborted-task',
          attempt: 1,
          role: 'route-judge',
          systemPrompt: 'Denied.',
          userContent: 'Should fail on aborted task.',
        }),
      ).rejects.toThrow('native-one-shot-original-submission-unavailable');
      db.prepare('UPDATE tasks SET record = ? WHERE id = ?').run(
        savedTasks[0].record,
        savedTasks[0].id,
      );

      // 7b. Still-running (non-terminal) task on director child -> rejected fail-closed
      db.prepare('UPDATE tasks SET record = ? WHERE id = ?').run(
        JSON.stringify({ ...firstTask, state: { status: 'running' } }),
        savedTasks[0].id,
      );
      await expect(
        host.ports.runNativeOperationOneShot!({
          operation: boundDirectorOp!,
          source: 'chapter-chain',
          invocationKey: 'chain:neg-running-task',
          attempt: 1,
          role: 'route-judge',
          systemPrompt: 'Denied.',
          userContent: 'Should fail on running task.',
        }),
      ).rejects.toThrow('native-one-shot-original-submission-unavailable');
      db.prepare('UPDATE tasks SET record = ? WHERE id = ?').run(
        savedTasks[0].record,
        savedTasks[0].id,
      );

      // 7c. Still-dispatching CLI attempt -> rejected fail-closed (attempt-unsettled)
      db.prepare("UPDATE closure_pi_attempts SET status = 'dispatching' WHERE attempt_id = ?").run(
        savedAttempts[0].attempt_id,
      );
      await expect(
        host.ports.runNativeOperationOneShot!({
          operation: boundDirectorOp!,
          source: 'chapter-chain',
          invocationKey: 'chain:neg-dispatching-attempt',
          attempt: 1,
          role: 'route-judge',
          systemPrompt: 'Denied.',
          userContent: 'Should fail on dispatching attempt.',
        }),
      ).rejects.toThrow('native-one-shot-original-attempt-unsettled');
      db.prepare('UPDATE closure_pi_attempts SET status = ? WHERE attempt_id = ?').run(
        savedAttempts[0].status,
        savedAttempts[0].attempt_id,
      );

      // 7d. Tampered closure.chapter-execution (toolName or child.invocationKey/attempt) -> rejected fail-closed
      const tamperedBinding = JSON.parse(savedBinding.binding_json) as {
        authority: { revisions: Record<string, string> };
      };
      const tamperedAuthRevs = JSON.parse(savedAuth.revisions_json) as Record<string, string>;
      const exec = JSON.parse(tamperedBinding.authority.revisions['closure.chapter-execution']) as {
        occurrence: { toolName: string };
        child: { invocationKey: string; attempt: number };
      };
      exec.occurrence.toolName = 'read_file';
      tamperedBinding.authority.revisions['closure.chapter-execution'] = JSON.stringify(exec);
      tamperedAuthRevs['closure.chapter-execution'] = JSON.stringify(exec);
      db.prepare(
        'UPDATE closure_pi_bindings SET binding_json = ? WHERE conversation_id = ? AND request_id = ?',
      ).run(JSON.stringify(tamperedBinding), directorMap.conversation_id, directorRequestId);
      db.prepare(
        "UPDATE closure_pi_authority SET revisions_json = ? WHERE scope = 'conversation' AND scope_id = ?",
      ).run(JSON.stringify(tamperedAuthRevs), directorMap.conversation_id);
      await expect(
        host.ports.runNativeOperationOneShot!({
          operation: boundDirectorOp!,
          source: 'chapter-chain',
          invocationKey: 'chain:neg-tampered-exec',
          attempt: 1,
          role: 'route-judge',
          systemPrompt: 'Denied.',
          userContent: 'Should fail on non-write_chapter execution witness.',
        }),
      ).rejects.toThrow('native-one-shot-original-submission-unavailable');
      db.prepare(
        'UPDATE closure_pi_bindings SET binding_json = ? WHERE conversation_id = ? AND request_id = ?',
      ).run(savedBinding.binding_json, directorMap.conversation_id, directorRequestId);
      db.prepare(
        "UPDATE closure_pi_authority SET revisions_json = ? WHERE scope = 'conversation' AND scope_id = ?",
      ).run(savedAuth.revisions_json, directorMap.conversation_id);

      const tamperedChildKeyBinding = JSON.parse(savedBinding.binding_json) as {
        authority: { revisions: Record<string, string> };
      };
      const tamperedChildKeyAuth = JSON.parse(savedAuth.revisions_json) as Record<string, string>;
      const execChildKey = JSON.parse(
        tamperedChildKeyBinding.authority.revisions['closure.chapter-execution'],
      ) as {
        child: { invocationKey: string; attempt: number };
      };
      execChildKey.child.invocationKey = 'chapter:forged-invocation-key';
      tamperedChildKeyBinding.authority.revisions['closure.chapter-execution'] =
        JSON.stringify(execChildKey);
      tamperedChildKeyAuth['closure.chapter-execution'] = JSON.stringify(execChildKey);
      db.prepare(
        'UPDATE closure_pi_bindings SET binding_json = ? WHERE conversation_id = ? AND request_id = ?',
      ).run(
        JSON.stringify(tamperedChildKeyBinding),
        directorMap.conversation_id,
        directorRequestId,
      );
      db.prepare(
        "UPDATE closure_pi_authority SET revisions_json = ? WHERE scope = 'conversation' AND scope_id = ?",
      ).run(JSON.stringify(tamperedChildKeyAuth), directorMap.conversation_id);
      await expect(
        host.ports.runNativeOperationOneShot!({
          operation: boundDirectorOp!,
          source: 'chapter-chain',
          invocationKey: 'chain:neg-tampered-child-invocation-key',
          attempt: 1,
          role: 'route-judge',
          systemPrompt: 'Denied.',
          userContent: 'Should fail on mismatched child.invocationKey.',
        }),
      ).rejects.toThrow('native-one-shot-original-submission-unavailable');
      db.prepare(
        'UPDATE closure_pi_bindings SET binding_json = ? WHERE conversation_id = ? AND request_id = ?',
      ).run(savedBinding.binding_json, directorMap.conversation_id, directorRequestId);
      db.prepare(
        "UPDATE closure_pi_authority SET revisions_json = ? WHERE scope = 'conversation' AND scope_id = ?",
      ).run(savedAuth.revisions_json, directorMap.conversation_id);

      // 7e. Direct ownerReadSelectors check: without nativeAuthorParamsHash succeeds; WITH nativeAuthorParamsHash MUST fail closed
      const adapter = BetterSqliteAdapter.open(dbPath);
      try {
        const selectors = createNativeOwnerReadSelectors(
          projectPath,
          'desktop-main',
          resolveCliModel,
        );
        const ownerCtx = {
          authority: { adjudicateInTx: adjudicateNativeAuthorityInTx },
          classifyAmbiguous: () => undefined,
          activeExternal: () => undefined,
          hasExternal: () => false,
          chapterContinuation: () => undefined,
          summaryContinuation: () => false,
          withChapterScope: <T>(_ref: PiNativeOperationRef, run: () => T) => run(),
          receiptScope: (op: PiNativeOperationRef) => op,
          discussionHistory: () => {
            throw new Error('unused');
          },
        };
        const dirBinding = JSON.parse(savedBinding.binding_json) as {
          authority: { revisions: Record<string, string> };
        };
        const dirControls = JSON.parse(
          dirBinding.authority.revisions['closure.turn-controls'],
        ) as NativeTurnControls;
        const baseInput = {
          sessionId: directorSessionId,
          originalRequestId: directorRequestId,
          configuredRoleWitness: true as const,
          expectedConversationId: directorMap.conversation_id,
          modelRef: dirControls.modelRef,
          fallbacks: dirControls.fallbacks,
          thinkingLevel: originalThinkingControl(dirControls),
          generation: dirControls.generation ?? undefined,
          maxOutputTokens: dirControls.outputCapTokens,
        };
        const witness = await adapter.transactionSyncQueued((tx) =>
          selectors.readOneShotOriginInTx(ownerCtx, tx, baseInput),
        );
        expect(witness.conversationId).toBe(directorMap.conversation_id);
        await expect(
          adapter.transactionSyncQueued((tx) =>
            selectors.readOneShotOriginInTx(ownerCtx, tx, {
              ...baseInput,
              nativeAuthorParamsHash: 'a'.repeat(64),
            }),
          ),
        ).rejects.toThrow('native-one-shot-original-submission-unavailable');
      } finally {
        await adapter.close();
      }
    } finally {
      db.prepare(
        'UPDATE closure_pi_bindings SET binding_json = ? WHERE conversation_id = ? AND request_id = ?',
      ).run(savedBinding.binding_json, directorMap.conversation_id, directorRequestId);
      db.prepare(
        "UPDATE closure_pi_authority SET revisions_json = ? WHERE scope = 'conversation' AND scope_id = ?",
      ).run(savedAuth.revisions_json, directorMap.conversation_id);
      db.close();
    }
  });

  it('keeps HTTP unknown attempts fail-closed even for an unanswered chapter-chain director root', async () => {
    const projectPath = createCliHostProject();
    const resolveHttpModel = finiteHttpModelResolver([HTTP_LEADER_REF, HTTP_DIRECTOR_REF]);
    resolverState.current = resolveHttpModel;
    setTaskSlotResolver((slot) => (slot === 'dispatch' ? HTTP_DIRECTOR_REF : HTTP_LEADER_REF));
    let directorTurnCount = 0;

    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
        if (call.payload.ref.modelId === HTTP_LEADER_REF.modelId) {
          return call.payload.request.messages.some((m) => m.role === 'tool')
            ? {
                model: HTTP_LEADER_REF.modelId,
                text: 'Done.',
                finishReason: 'stop',
                usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
              }
            : {
                model: HTTP_LEADER_REF.modelId,
                text: '',
                finishReason: 'tool_use',
                toolCalls: [{ id: 'http-wc-1', name: 'write_chapter', arguments: '{}' }],
                usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
              };
        }
        directorTurnCount++;
        return {
          model: HTTP_DIRECTOR_REF.modelId,
          text: '',
          finishReason: 'tool_use',
          toolCalls: [
            { id: `http-dir-${directorTurnCount}`, name: 'chapter_read', arguments: '{}' },
          ],
          usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
        };
      },
    });
    for (const ref of [HTTP_LEADER_REF, HTTP_DIRECTOR_REF]) {
      gateway.setModelHardLimits(ref.keyId, ref.modelId, {
        version: 1,
        provenance: 'http-fixture',
        contextWindow: 65536,
        maxOutputTokens: 16384,
      });
    }
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: resolveHttpModel,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(host);

    const leaderSessionId = `http-leader-${randomUUID()}`;
    const leaderRequestId = `turn:${leaderSessionId}:${randomUUID()}`;
    const directorSessionId = `http-director-${randomUUID()}`;
    const directorRequestId = `child:${directorSessionId}`;
    const capture = captureNativeOperation(
      {
        projectPath,
        roles: {
          director: {
            slot: 'dispatch',
            toolCandidates: [
              {
                id: 'chapter_read',
                description: 'Read chapter',
                parametersJson: { type: 'object', properties: {}, additionalProperties: false },
              },
            ],
            permissionMode: 'discussion',
            maxRounds: 30,
          },
          'plan-review': {
            slot: 'plan-review',
            toolCandidates: [],
            permissionMode: 'discussion',
            maxRounds: 30,
          },
        },
        runPlan: { planId: 'ordinary-default-v1' },
      },
      () => ({ ceilingTokens: 1_000_000 }),
    );

    let boundDirectorOp: PiNativeOperationRef | undefined;
    let httpCallbackError: unknown;
    await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: leaderSessionId,
        requestId: leaderRequestId,
        modelRef: HTTP_LEADER_REF,
        operationCapture: capture,
        userContent: 'Write chapter.',
        tools: [
          {
            id: 'write_chapter',
            description: 'Write chapter',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
        permissionMode: 'discussion',
        maxRounds: 2,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        try {
          const occurrence = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId!,
            callId: call.callId,
            callIndex: call.callIndex!,
            toolName: call.toolName,
          };
          const executionKey = `chapter:${leaderSessionId}:leaf:${occurrence.sourceMessageId}:${occurrence.callIndex}:${occurrence.callId}`;
          const dirRes = await host.ports.runNativeChild(
            {
              projectPath,
              parentSessionId: leaderSessionId,
              childSessionId: directorSessionId,
              requestId: directorRequestId,
              role: 'director-agent',
              permissionMode: 'discussion',
              systemPrompt: 'Director.',
              taskPrompt: 'Plan.',
              tools: [
                {
                  id: 'chapter_read',
                  description: 'Read chapter',
                  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
                },
              ],
              toolErrorPolicy: THREE_TOOL_ERROR_ROUNDS,
              maxRounds: 30,
              abort: new AbortController().signal,
              operation: {
                ref: {
                  projectPath,
                  sessionId: leaderSessionId,
                  originalRequestId: leaderRequestId,
                },
                role: 'director',
                source: 'chapter-chain',
                invocationKey: executionKey,
                attempt: 1,
                toolOccurrence: occurrence,
                localRoot: true,
                onOperationBound: (ref) => {
                  boundDirectorOp = ref;
                },
              },
            },
            async () => ({ output: 'fail', isError: true }),
          );
          expect(dirRes.status).toBe('error');

          // Mark an HTTP attempt status='unknown' -> MUST STILL be rejected fail-closed (never relax HTTP holds!)
          const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
          try {
            const map = db
              .prepare('SELECT conversation_id FROM closure_pi_session_map WHERE business_id = ?')
              .get(directorSessionId) as { conversation_id: string };
            db.prepare(
              "UPDATE closure_pi_attempts SET status = 'unknown' WHERE conversation_id = ?",
            ).run(map.conversation_id);
          } finally {
            db.close();
          }

          await expect(
            host.ports.runNativeOperationOneShot!({
              operation: boundDirectorOp!,
              source: 'chapter-chain',
              invocationKey: `chain:${executionKey}:node:brief-reviewer-node:revision:1`,
              attempt: 1,
              role: 'plan-review',
              systemPrompt: 'Reviewer.',
              userContent: 'Should fail on HTTP unknown hold.',
            }),
          ).rejects.toThrow('native-one-shot-original-attempt-unsettled');

          return { output: 'checked' };
        } catch (err) {
          httpCallbackError = err;
          throw err;
        }
      },
    );
    if (httpCallbackError) throw httpCallbackError;
  });

  it('rejects a CLI primary + HTTP fallback unknown attempt fail-closed even for an unanswered chapter-chain director root', async () => {
    const projectPath = createCliHostProject();
    const baseResolver = finiteHttpModelResolver([
      LEADER_REF,
      DIRECTOR_REF,
      REVIEWER_REF,
      HTTP_DIRECTOR_REF,
    ]);
    const resolveMixedModel = (ref: ModelRef) =>
      ref.keyId === HTTP_DIRECTOR_REF.keyId
        ? baseResolver(ref)
        : {
            ...baseResolver(ref),
            protocol: 'antigravity-cli' as const,
            cliExecutable: 'finite-no-process-agy',
          };
    resolverState.current = resolveMixedModel;
    setTaskSlotResolver((slot) =>
      slot === 'dispatch' ? { ...DIRECTOR_REF, fallbacks: [HTTP_DIRECTOR_REF] } : REVIEWER_REF,
    );

    cleanups.push(
      registerCliProviderAdapter({
        protocol: 'antigravity-cli',
        capabilities: {
          text: true,
          closureTools: true,
          streaming: true,
          structuredOutput: false,
          vision: false,
          toolIsolation: 'verified',
          dynamicTools: 'next-turn',
          roundLimit: 'provider',
          usage: 'turn',
          exactResume: false,
        },
        discover: async () => ({
          protocol: 'antigravity-cli',
          status: 'ready',
          checkedAt: 1,
          models: [],
        }),
        runTurn: async (input, callbacks) => {
          if (input.tools.some((tool) => tool.id === 'write_chapter')) {
            callbacks.onVisibleRound('leader-write-chapter');
            await callbacks.onAssistant({
              id: 'leader-wc-http-fb',
              boundary: 'assistant-round',
              text: '',
              toolCalls: [
                { id: 'wc-http-fb-1', name: 'write_chapter', arguments: { episodeId: 'ep-4' } },
              ],
            });
            return { text: 'Done.', usageComplete: false };
          }
          for (let round = 1; round <= 3; round++) {
            callbacks.onVisibleRound(`director-http-fb-error-${round}`);
            await callbacks.onAssistant({
              id: `director-http-fb-batch-${round}`,
              boundary: 'assistant-round',
              text: '',
              toolCalls: [
                {
                  id: `dir-http-fb-tool-${round}`,
                  name: 'chapter_read',
                  arguments: { chapterId: `missing-${round}` },
                },
              ],
            });
          }
          await new Promise<never>((_resolve, reject) => {
            if (input.signal.aborted) reject(input.signal.reason);
            else
              input.signal.addEventListener('abort', () => reject(input.signal.reason), {
                once: true,
              });
          });
          throw new Error('unreachable');
        },
      }),
    );

    const gateway = createGatewayModels({
      gatewayDispatch: async (): Promise<TextGenerationResponse> => {
        throw new Error('offline fixture should not dispatch HTTP');
      },
    });
    gateway.setModelHardLimits(HTTP_DIRECTOR_REF.keyId, HTTP_DIRECTOR_REF.modelId, {
      version: 1,
      provenance: 'http-fallback-fixture',
      contextWindow: 65536,
      maxOutputTokens: 16384,
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: resolveMixedModel,
      qualifyExternalTurn: () => undefined,
      resolveExternalTurnMode: (_ref, tools) => (tools ? 'closure-tools' : 'text-only'),
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 8_000_000 }) },
    });
    hosts.push(host);

    const leaderSessionId = `mixed-leader-${randomUUID()}`;
    const leaderRequestId = `turn:${leaderSessionId}:${randomUUID()}`;
    const directorSessionId = `mixed-director-${randomUUID()}`;
    const directorRequestId = `child:${directorSessionId}`;
    const capture = captureNativeOperation(
      {
        projectPath,
        roles: {
          director: {
            slot: 'dispatch',
            toolCandidates: [
              {
                id: 'chapter_read',
                description: 'Read chapter',
                parametersJson: {
                  type: 'object',
                  properties: { chapterId: { type: 'string' } },
                  additionalProperties: false,
                },
              },
            ],
            permissionMode: 'discussion',
            maxRounds: 30,
          },
          'plan-review': {
            slot: 'plan-review',
            toolCandidates: [],
            permissionMode: 'discussion',
            maxRounds: 30,
          },
        },
        runPlan: { planId: 'ordinary-default-v1' },
      },
      () => ({ ceilingTokens: 8_000_000 }),
    );

    let boundDirectorOp: PiNativeOperationRef | undefined;
    let mixedCallbackError: unknown;
    await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: leaderSessionId,
        requestId: leaderRequestId,
        modelRef: LEADER_REF,
        operationCapture: capture,
        userContent: 'Write chapter 4.',
        tools: [
          {
            id: 'write_chapter',
            description: 'Write chapter',
            parametersJson: {
              type: 'object',
              properties: { episodeId: { type: 'string' } },
              additionalProperties: false,
            },
          },
        ],
        permissionMode: 'discussion',
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        try {
          const occurrence = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId!,
            callId: call.callId,
            callIndex: call.callIndex!,
            toolName: call.toolName,
          };
          const executionKey = `chapter:${leaderSessionId}:leaf:${occurrence.sourceMessageId}:${occurrence.callIndex}:${occurrence.callId}`;
          const directorOutcome = await host.ports.runNativeChild(
            {
              projectPath,
              parentSessionId: leaderSessionId,
              childSessionId: directorSessionId,
              requestId: directorRequestId,
              role: 'director-agent',
              permissionMode: 'discussion',
              systemPrompt: 'Director prompt.',
              taskPrompt: 'Plan chapter 4.',
              tools: [
                {
                  id: 'chapter_read',
                  description: 'Read chapter',
                  parametersJson: {
                    type: 'object',
                    properties: { chapterId: { type: 'string' } },
                    additionalProperties: false,
                  },
                },
              ],
              toolErrorPolicy: THREE_TOOL_ERROR_ROUNDS,
              maxRounds: 30,
              abort: new AbortController().signal,
              operation: {
                ref: {
                  projectPath,
                  sessionId: leaderSessionId,
                  originalRequestId: leaderRequestId,
                },
                role: 'director',
                source: 'chapter-chain',
                invocationKey: executionKey,
                attempt: 1,
                toolOccurrence: occurrence,
                localRoot: true,
                onOperationBound: (ref) => {
                  boundDirectorOp = ref;
                },
              },
            },
            async () => ({ output: 'Error: missing', isError: true }),
          );
          expect(directorOutcome.status).toBe('error');

          // Simulate an HTTP fallback attempt under CLI primary ending in status='unknown' (no cliFallbackRetired)
          const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
          try {
            const map = db
              .prepare('SELECT conversation_id FROM closure_pi_session_map WHERE business_id = ?')
              .get(directorSessionId) as { conversation_id: string };
            const bindingRow = db
              .prepare(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
              )
              .get(map.conversation_id, directorRequestId) as { binding_json: string };
            const dirControls = JSON.parse(
              (
                JSON.parse(bindingRow.binding_json) as {
                  authority: { revisions: Record<string, string> };
                }
              ).authority.revisions['closure.turn-controls'],
            ) as NativeTurnControls;
            const att = db
              .prepare(
                'SELECT attempt_id, outcome_json FROM closure_pi_attempts WHERE conversation_id = ?',
              )
              .get(map.conversation_id) as { attempt_id: string; outcome_json: string };
            const outcome = JSON.parse(att.outcome_json) as Record<string, unknown>;
            const httpFallbackOutcome = {
              ...outcome,
              cliInvocation: {
                version: 1,
                originalRequestId: directorRequestId,
                target: {
                  protocol: 'openai-compatible',
                  modelRef: HTTP_DIRECTOR_REF,
                  fallbackIndex: 1,
                  previousAttemptId: 'prev-cli-attempt',
                  hardLimits: {
                    version: 1,
                    provenance: 'http-fallback-fixture',
                    contextWindow: 65536,
                    maxOutputTokens: 16384,
                  },
                },
              },
            };
            delete (httpFallbackOutcome as Record<string, unknown>).cliFallbackRetired;
            expect(
              isTerminatedExternalChapterAttempt(
                httpFallbackOutcome,
                directorRequestId,
                dirControls,
              ),
            ).toBe(false);
            db.prepare(
              "UPDATE closure_pi_attempts SET status = 'unknown', outcome_json = ? WHERE attempt_id = ?",
            ).run(JSON.stringify(httpFallbackOutcome), att.attempt_id);
          } finally {
            db.close();
          }

          await expect(
            host.ports.runNativeOperationOneShot!({
              operation: boundDirectorOp!,
              source: 'chapter-chain',
              invocationKey: `chain:${executionKey}:node:brief-reviewer-node:revision:1`,
              attempt: 1,
              role: 'plan-review',
              systemPrompt: 'Reviewer.',
              userContent: 'Should reject CLI primary + HTTP fallback unknown attempt.',
            }),
          ).rejects.toThrow('native-one-shot-original-attempt-unsettled');

          return { output: 'checked-mixed-http-fallback' };
        } catch (err) {
          mixedCallbackError = err;
          throw err;
        }
      },
    );
    if (mixedCallbackError) throw mixedCallbackError;
  });
});
