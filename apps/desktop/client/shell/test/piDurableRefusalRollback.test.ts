import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  type PiNativeToolSpec,
  type PiNativeTurnEvent,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  PI_STREAM_REPLACED_DIAGNOSTIC_TYPE,
  createGatewayModels,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  createProjectionRefusalObserver,
  isReadonlyToolCall,
  runTurnWithRefusalRollback,
} from '../main/runtime/piDurable/dialogueHost/preWriteCheckpoint';
import {
  REFUSAL_ROLLBACK_OMIT_KIND,
  createTurnMutationWatermark,
  isSafetyRefusalAssistantMessage,
  markWatermarkMutatingStart,
  planRefusalTurnRollback,
  reconcileWatermarkFromTurnEntries,
} from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/refusalTurnRollback';
import { readSessionPresentationHistory } from '@closure/pi-runtime-host/runtime/piDurable/sessionPresentationHistory';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];
const openHosts: ClosureDialogueHost[] = [];

function createFixtureProject(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  allowPath(dir);
  _setModelConfigDirForTest(path.join(dir, 'model-config'));
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  saveProject(dir, createEmptyProjectDocument('Refusal Rollback Fixture'));
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
    'utf-8',
  );
  return dir;
}

const TOOL_SPECS: readonly PiNativeToolSpec[] = [
  {
    id: 'read_chapters',
    description: 'Read chapters',
    parametersJson: { type: 'object', properties: {} },
  },
  {
    id: 'recall_story',
    description: 'Recall story',
    parametersJson: { type: 'object', properties: {} },
  },
  {
    id: 'write_file',
    description: 'Write file',
    parametersJson: { type: 'object', properties: {} },
  },
];

afterEach(async () => {
  vi.restoreAllMocks();
  while (openHosts.length > 0) await openHosts.pop()!.close();
  _setModelConfigDirForTest(null);
  for (const dir of tempDirs.splice(0)) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('B2 refusal turn rollback, Fail-Closed whitelist & history/projection sync', () => {
  it('(1) classifies unknown/external MCP tools, ask_author, and write tools as mutating Fail-Closed', () => {
    expect(isReadonlyToolCall('read_chapters', {})).toBe(true);
    expect(isReadonlyToolCall('recall_story', { query: 'hero' })).toBe(true);
    expect(isReadonlyToolCall('inspect_world', {})).toBe(true);
    expect(isReadonlyToolCall('search_craft', {})).toBe(true);
    expect(isReadonlyToolCall('world_table_mutate', { dryRun: true })).toBe(true);
    expect(isReadonlyToolCall('build_world_snapshot', { readOnly: true })).toBe(true);
    expect(isReadonlyToolCall('safe_entity_rename', { action: 'preview' })).toBe(true);
    expect(
      isReadonlyToolCall('configure_writing_style_and_rules', { action: 'list_presets' }),
    ).toBe(true);

    // Fail-Closed: unknown, external MCP, interactive ask_author, and mutating tools -> false
    expect(isReadonlyToolCall('unknown_external_mcp', {})).toBe(false);
    expect(isReadonlyToolCall('mcp__github__create_issue', { dryRun: true })).toBe(false);
    expect(isReadonlyToolCall('ask_author', { question: 'Pick one' })).toBe(false);
    expect(isReadonlyToolCall('write_chapter', {})).toBe(false);
    expect(isReadonlyToolCall('chapter_write', {})).toBe(false);
    expect(isReadonlyToolCall('world_table_mutate', { dryRun: false })).toBe(false);
    expect(isReadonlyToolCall('build_world_snapshot', {})).toBe(false);
    expect(isReadonlyToolCall('run_audit_rescue', { saveSnapshot: true })).toBe(false);
    expect(
      isReadonlyToolCall('run_audit_rescue', { applyToChapter: false, saveSnapshot: false }),
    ).toBe(true);
    expect(isReadonlyToolCall('promote_research_cache', {})).toBe(false);

    // Unified HTTP-200 soft refusal screening via screenSafetyRefusalFast
    const softRefusalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: '抱歉，我无法生成此类违规内容。' }],
    } as unknown as AssistantMessage;
    const apologylessRefusalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: '我无法生成此类内容。' }],
    } as unknown as AssistantMessage;
    const normalProseMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: '雨水沿着屋檐滑落，他缓缓推开木门。' }],
    } as unknown as AssistantMessage;
    expect(isSafetyRefusalAssistantMessage(softRefusalMsg)).toBe(true);
    expect(isSafetyRefusalAssistantMessage(apologylessRefusalMsg)).toBe(true);
    expect(isSafetyRefusalAssistantMessage(normalProseMsg)).toBe(false);
  });

  it('(2) State 1 zero-write multi-step readonly refusal: full append-only rollback, clean retry without duplicate user turn, zero ghosts across native & presentation history', async () => {
    const projectPath = createFixtureProject('b2-state1-readonly-');
    const sessionId = 'sess-b2-state1';
    const seenUserMessageCounts: number[] = [];
    let callNum = 0;

    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
        callNum += 1;
        seenUserMessageCounts.push(
          call.payload.request.messages.filter((m) => m.role === 'user').length,
        );
        if (callNum === 1) {
          return {
            model: call.payload.ref.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [{ id: 'tc-r1', name: 'read_chapters', arguments: '{}' }],
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          };
        }
        if (callNum === 2) {
          return {
            model: call.payload.ref.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [{ id: 'tc-r2', name: 'recall_story', arguments: '{}' }],
            usage: { promptTokens: 25, completionTokens: 10, totalTokens: 35 },
          };
        }
        if (callNum === 3) {
          return {
            model: call.payload.ref.modelId,
            text: '抱歉，我无法生成此类违规内容。',
            finishReason: 'stop',
            usage: { promptTokens: 30, completionTokens: 12, totalTokens: 42 },
          };
        }
        return {
          model: call.payload.ref.modelId,
          text: '雾气弥漫码头，他按住剑柄听着潮声。',
          finishReason: 'stop',
          usage: { promptTokens: 20, completionTokens: 18, totalTokens: 38 },
        };
      },
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: (ref) => ({
        ...ref,
        protocol: 'openai-compatible',
        capability: 'text',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'sk-test',
        limits: { contextWindow: 128_000, maxOutputTokens: 4096 },
      }),
    });
    openHosts.push(host);

    const events: PiNativeTurnEvent[] = [];
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId,
        requestId: 'turn-b2-state1',
        userContent: '查一下前文并续写码头对峙。',
        tools: TOOL_SPECS,
        modelRef: { keyId: 'k-test', modelId: 'm-test' },
        permissionMode: 'execution',
        abort: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
      },
      async (call) => ({ output: `readonly:${call.toolName}` }),
    );

    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(callNum).toBe(4);
    // Attempt 2 starts cleanly with exactly 1 pi.user (Attempt 1's pi.user was omitted!)
    expect(seenUserMessageCounts[3]).toBe(1);

    const rollbacks = events.filter((e) => e.kind === 'turn_rollback');
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]).toMatchObject({
      kind: 'turn_rollback',
      mode: 'full-readonly-turn',
      preservedWriteTools: [],
      nextStage: 'l1-same-model',
    });
    expect(rollbacks[0]!.rollbackEntryIds.length).toBeGreaterThanOrEqual(5);
    expect(
      events.some(
        (e) => e.kind === 'model_retry' && e.retry.reasonCode === 'refusal-turn-rollback',
      ),
    ).toBe(true);

    // Refused assistant text was suppressed and never projected; final reply was projected
    const assistantEvents = events.filter((e) => e.kind === 'assistant');
    expect(assistantEvents.some((e) => e.text.includes('无法生成'))).toBe(false);
    expect(assistantEvents.at(-1)?.text).toContain('雾气弥漫码头');

    // Both readNativeSessionHistory and readSessionPresentationHistory (paginated) have ZERO ghosts
    const nativeHist = await host.ports.readNativeSessionHistory!({
      projectPath,
      sessionId,
      limit: 50,
    });
    expect(nativeHist.status).toBe('ok');
    if (nativeHist.status === 'ok') {
      expect(
        nativeHist.entries.filter((e) => e.raw.kind !== 'pi.system').map((e) => e.raw.kind),
      ).toEqual(['pi.user', 'pi.assistant']);
      expect(JSON.stringify(nativeHist.entries)).not.toContain('无法生成');
      expect(JSON.stringify(nativeHist.entries)).not.toContain(REFUSAL_ROLLBACK_OMIT_KIND);
      expect(JSON.stringify(nativeHist.entries)).toContain('雾气弥漫码头');
    }

    // Paginated readNativeSessionHistory (limit: 2) refills cleanly across omitted entries without empty pages
    const nativePage = await host.ports.readNativeSessionHistory!({
      projectPath,
      sessionId,
      limit: 2,
    });
    expect(nativePage.status).toBe('ok');
    if (nativePage.status === 'ok') {
      expect(
        nativePage.entries.filter((e) => e.raw.kind !== 'pi.system').length,
      ).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(nativePage.entries)).not.toContain('无法生成');
      expect(JSON.stringify(nativePage.entries)).not.toContain(REFUSAL_ROLLBACK_OMIT_KIND);
    }

    const presPage1 = await readSessionPresentationHistory({ projectPath, sessionId, limit: 2 });
    expect(presPage1.status).toBe('ok');
    if (presPage1.status === 'ok') {
      expect(presPage1.entries.map((e) => e.raw.kind)).toEqual(['pi.user', 'pi.assistant']);
      expect(JSON.stringify(presPage1.entries)).not.toContain('无法生成');
      expect(JSON.stringify(presPage1.entries)).not.toContain(REFUSAL_ROLLBACK_OMIT_KIND);
    }

    // Append-only billing ledger preserves all 4 physical attempts
    const db = new Database(
      path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const attempts = db.prepare('SELECT COUNT(*) AS n FROM closure_pi_attempts').get() as {
        n: number;
      };
      expect(attempts.n).toBe(4);
      const omitRows = db
        .prepare("SELECT COUNT(*) AS n FROM entries WHERE json_extract(record, '$.kind') = ?")
        .get(REFUSAL_ROLLBACK_OMIT_KIND) as { n: number };
      expect(omitRows.n).toBe(1);
    } finally {
      db.close();
    }
  });

  it('(3) State 2 post-write tail refusal: preserves committed write tool with ZERO replay, omits only trailing readonly + refusal, injects anchor', async () => {
    const projectPath = createFixtureProject('b2-state2-postwrite-');
    const sessionId = 'sess-b2-state2';
    const seenSystems: Array<string | undefined> = [];
    let callNum = 0;
    let writeToolExecutions = 0;
    let readToolExecutions = 0;

    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
        callNum += 1;
        seenSystems.push(
          call.payload.request.messages
            .filter((m) => m.role === 'system')
            .map((m) => (typeof m.content === 'string' ? m.content : ''))
            .join('\n'),
        );
        if (callNum === 1) {
          return {
            model: call.payload.ref.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [{ id: 'tc-w1', name: 'write_file', arguments: '{"filePath":"ch-1.md"}' }],
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          };
        }
        if (callNum === 2) {
          return {
            model: call.payload.ref.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [{ id: 'tc-r-tail', name: 'read_chapters', arguments: '{}' }],
            usage: { promptTokens: 25, completionTokens: 10, totalTokens: 35 },
          };
        }
        if (callNum === 3) {
          return {
            model: call.payload.ref.modelId,
            text: '我无法生成此类内容。',
            finishReason: 'stop',
            usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
          };
        }
        return {
          model: call.payload.ref.modelId,
          text: '第一章已落盘完毕，以下为后续节奏说明。',
          finishReason: 'stop',
          usage: { promptTokens: 30, completionTokens: 16, totalTokens: 46 },
        };
      },
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: (ref) => ({
        ...ref,
        protocol: 'openai-compatible',
        capability: 'text',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'sk-test',
        limits: { contextWindow: 128_000, maxOutputTokens: 4096 },
      }),
    });
    openHosts.push(host);

    const events: PiNativeTurnEvent[] = [];
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId,
        requestId: 'turn-b2-state2',
        userContent: '把第一章落盘后再总结节奏。',
        systemPrompt: 'Base system instructions.',
        tools: TOOL_SPECS,
        modelRef: { keyId: 'k-test', modelId: 'm-test' },
        permissionMode: 'execution',
        abort: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
      },
      async (call) => {
        if (call.toolName === 'write_file') {
          writeToolExecutions += 1;
          return { output: 'write_file:saved:ch-1' };
        }
        readToolExecutions += 1;
        return { output: 'read_chapters:tail' };
      },
    );

    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(writeToolExecutions).toBe(1);
    expect(readToolExecutions).toBe(1);

    const rollbacks = events.filter((e) => e.kind === 'turn_rollback');
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]).toMatchObject({
      kind: 'turn_rollback',
      mode: 'post-write-tail',
      preservedWriteTools: ['write_file'],
      nextStage: 'l1-same-model',
    });
    // Retry attempt received the post-write continuation system anchor
    expect(seenSystems[3]).toContain('前序写入工具（write_file）已落盘，严禁重复写入');

    // History keeps write_file & final reply while hiding rolled-back trailing read_chapters & refusal
    const nativeHist = await host.ports.readNativeSessionHistory!({
      projectPath,
      sessionId,
      limit: 50,
    });
    expect(nativeHist.status).toBe('ok');
    if (nativeHist.status === 'ok') {
      const serialized = JSON.stringify(nativeHist.entries);
      expect(serialized).toContain('write_file:saved:ch-1');
      expect(serialized).toContain('第一章已落盘完毕');
      expect(serialized).not.toContain('read_chapters:tail');
      expect(serialized).not.toContain('我无法生成此类内容');
    }

    const presHist = await readSessionPresentationHistory({ projectPath, sessionId, limit: 50 });
    expect(presHist.status).toBe('ok');
    if (presHist.status === 'ok') {
      const serialized = JSON.stringify(presHist.entries);
      expect(serialized).toContain('write_file:saved:ch-1');
      expect(serialized).toContain('第一章已落盘完毕');
      expect(serialized).not.toContain('read_chapters:tail');
      expect(serialized).not.toContain('我无法生成此类内容');
    }
  });

  it('(4) mutatingPending Fail-Closed aborts rollback without omitting or replaying, and projection observer handles stream-replaced cleanly', async () => {
    // Unit-level watermark + plan check when a mutating tool started without committed pi.tool-result
    const wm = createTurnMutationWatermark();
    markWatermarkMutatingStart(wm, 'tc-pending-1', 'chapter_write');
    const entries = [
      { id: 10, kind: 'pi.user', model: [{ role: 'user', content: 'write' }] },
      {
        id: 11,
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'tc-pending-1', name: 'chapter_write', arguments: {} },
            ],
          },
        ],
      },
    ];
    reconcileWatermarkFromTurnEntries(entries, wm);
    expect(wm.mutatingPending).toBe(true);
    expect(planRefusalTurnRollback(entries, wm)).toEqual({
      action: 'abort-mutating-pending',
      preservedWriteTools: [],
    });

    // Orchestrator-level Fail-Closed check: never calls conversation.submit or retries!
    const submitSpy = vi.fn();
    let attemptCalls = 0;
    const fakeHost = {
      context: {} as never,
      runtime: {
        adapter: {
          get: async () => ({ id: 9 }),
          all: async () => entries.map((e) => ({ id: e.id, record: JSON.stringify(e) })),
        },
      },
    } as never;
    const outcome = await runTurnWithRefusalRollback({
      host: fakeHost,
      conversation: { submit: submitSpy } as never,
      conversationId: '1',
      baseRequestId: 'req-pending',
      abort: new AbortController().signal,
      now: () => 1000,
      onEvent: () => undefined,
      notifyRetry: () => undefined,
      policy: { enabled: true, sameModelRetries: 2 },
      isHostClosingOrClosed: () => false,
      isEnhancedPrivateStaging: () => false,
      hasEnhancedFallbackArmed: false,
      safetyRefusalFallbackConversations: new Set(),
      isNativeSafetyRefusalOutcome: async () => true,
      finishTurn: async () => false,
      executeAttempt: async () => {
        attemptCalls += 1;
        return { status: 'error', error: 'PROHIBITED_CONTENT' };
      },
    });
    expect(attemptCalls).toBe(1);
    expect(submitSpy).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      status: 'error',
      error: 'refusal-rollback-blocked:mutating-tool-pending',
    });

    // Projection observer: PI_STREAM_REPLACED_DIAGNOSTIC_TYPE resets stream and emits stream_replaced + assistant_start + model_retry
    const projEvents: PiNativeTurnEvent[] = [];
    let resetCount = 0;
    const observer = createProjectionRefusalObserver({
      host: fakeHost,
      conversationId: '1',
      now: () => 2000,
      onEvent: (ev) => projEvents.push(ev),
      notifyRetry: () => undefined,
      clearStreamState: () => undefined,
      resetStreamForReplacement: () => `pi-stream-replaced-${++resetCount}`,
    });
    observer.observePartialDiagnostics(
      {
        role: 'assistant',
        content: [],
        diagnostics: [
          {
            type: PI_STREAM_REPLACED_DIAGNOSTIC_TYPE,
            timestamp: 1999,
            details: {
              stage: 'l1-same-model',
              reason: 'multilingual_hard_refusal_detected',
              attempt: 1,
              maxAttempts: 2,
            },
          },
        ],
      } as unknown as AssistantMessage,
      'run:1',
    );
    expect(resetCount).toBe(1);
    expect(projEvents.map((e) => e.kind)).toEqual([
      'stream_replaced',
      'assistant_start',
      'model_retry',
    ]);
    expect(projEvents[0]).toMatchObject({
      kind: 'stream_replaced',
      messageId: 'pi-stream-replaced-1',
      stage: 'l1-same-model',
      attempt: 1,
      maxAttempts: 2,
    });
    expect(projEvents[2]).toMatchObject({
      kind: 'model_retry',
      retry: { reasonCode: 'refusal-l1-same-model', attempt: 1, maxRetries: 2 },
    });

    // Partial + committed duplicate stream-replaced diagnostic debits shared RefusalRetryBudget only ONCE
    let dedupAttempts = 0;
    const dedupSubmit = vi.fn(async () => ({ wait: async () => undefined }));
    const dedupFakeHost = {
      context: {} as never,
      runtime: {
        adapter: {
          get: async () => ({ id: 9 }),
          all: async () => [
            {
              id: 10,
              record: JSON.stringify({
                id: 10,
                kind: 'pi.user',
                model: [{ role: 'user', content: 'hi' }],
              }),
            },
            {
              id: 11,
              record: JSON.stringify({
                id: 11,
                kind: 'pi.assistant',
                model: [
                  {
                    role: 'assistant',
                    content: [{ type: 'text', text: '抱歉，我无法生成此类内容。' }],
                  },
                ],
              }),
            },
          ],
        },
      },
    } as never;
    const dedupObserver = createProjectionRefusalObserver({
      host: dedupFakeHost,
      conversationId: '2',
      now: () => 2500,
      onEvent: () => undefined,
      notifyRetry: () => undefined,
      clearStreamState: () => undefined,
      resetStreamForReplacement: () => 'pi-stream-dedup',
    });
    const dupDiagMsg = {
      role: 'assistant',
      content: [],
      diagnostics: [
        {
          type: PI_STREAM_REPLACED_DIAGNOSTIC_TYPE,
          timestamp: 2499,
          details: { stage: 'l1-same-model', reason: 'safety_refusal', attempt: 1, maxAttempts: 2 },
        },
      ],
    } as unknown as AssistantMessage;
    const dedupOutcome = await runTurnWithRefusalRollback({
      host: dedupFakeHost,
      conversation: { submit: dedupSubmit } as never,
      conversationId: '2',
      baseRequestId: 'req-dedup',
      abort: new AbortController().signal,
      now: () => 2500,
      onEvent: () => undefined,
      notifyRetry: () => undefined,
      policy: { enabled: true, sameModelRetries: 2 },
      isHostClosingOrClosed: () => false,
      isEnhancedPrivateStaging: () => false,
      hasEnhancedFallbackArmed: false,
      safetyRefusalFallbackConversations: new Set(),
      isNativeSafetyRefusalOutcome: async () => dedupAttempts === 1,
      finishTurn: async () => false,
      executeAttempt: async () => {
        dedupAttempts += 1;
        if (dedupAttempts === 1) {
          // Both partial AND committed observe the exact same diagnostic -> must debit 1 (leaving 1 of 2 for rollback!)
          dedupObserver.observePartialDiagnostics(dupDiagMsg, 'gen:1');
          dedupObserver.syncCommittedAssistantDiagnostics('11', dupDiagMsg);
          return { status: 'error', error: 'PROHIBITED_CONTENT' };
        }
        return { status: 'completed', answerEntryId: '12' };
      },
    });
    expect(dedupAttempts).toBe(2);
    expect(dedupSubmit).toHaveBeenCalledTimes(1);
    expect(dedupOutcome).toMatchObject({ status: 'completed' });

    // sameModelRetries === 0 returns original outcome untouched even when mutating tool is pending
    const zeroRetryOutcome = await runTurnWithRefusalRollback({
      host: fakeHost,
      conversation: { submit: submitSpy } as never,
      conversationId: '1',
      baseRequestId: 'req-zero',
      abort: new AbortController().signal,
      now: () => 3000,
      onEvent: () => undefined,
      notifyRetry: () => undefined,
      policy: { enabled: true, sameModelRetries: 0 },
      isHostClosingOrClosed: () => false,
      isEnhancedPrivateStaging: () => false,
      hasEnhancedFallbackArmed: false,
      safetyRefusalFallbackConversations: new Set(),
      isNativeSafetyRefusalOutcome: async () => true,
      finishTurn: async () => false,
      executeAttempt: async () => ({ status: 'error', error: 'PROHIBITED_CONTENT' }),
    });
    expect(zeroRetryOutcome).toEqual({ status: 'error', error: 'PROHIBITED_CONTENT' });
  });
});
