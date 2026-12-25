import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  type NativeReadContext,
  type PiNativeTurnEvent,
} from '@closure/shared-contracts';
import { getDefaultRunSteeringManager } from '@closure/desktop-agent';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { _setModelConfigDirForTest } from '../main/ipc/configIpc';
import { createGatewayModels } from '../main/runtime/piDurable/modelsGateway';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  wrapPreWriteBackupExecutor,
  isLikelyReadonlyToolName,
} from '../main/runtime/piDurable/dialogueHost/preWriteCheckpoint';
import * as backupScheduler from '../main/ipc/backupScheduler';
import { readFileHandler, searchHandler } from '../main/ipc/toolHandlers/fileHandlers';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];
const openHosts: ClosureDialogueHost[] = [];

function createProjectFixture(prefix: string, opts?: { adult?: boolean }): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  allowPath(dir);
  _setModelConfigDirForTest(path.join(dir, 'model-config'));
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'materials'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  const doc = createEmptyProjectDocument('P1M1 Host Fixture');
  saveProject(dir, doc);
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({
      bookDistributionProfile: opts?.adult ? 'adult_native_r18' : 'public_serialized',
    }),
    'utf-8',
  );
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openHosts.length > 0) {
    await openHosts.pop()!.close();
  }
  _setModelConfigDirForTest(null);
  for (const dir of tempDirs.splice(0)) {
    getDefaultRunSteeringManager().evictProject(dir);
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('P1M1 DialogueHost, ModelsGateway & Dual-Track Fixes (Items 2, 4A, 5, 6, 7, 10, 11)', () => {
  it('Item 2: concurrent resolveConversation on brand-new sessionId shares one single-flight conversation without creating orphans', async () => {
    const projectPath = createProjectFixture('p1m1-resolve-race-');
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => ({
        model: call.payload.ref.modelId,
        text: 'ok',
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      }),
    });
    const host = await openClosureDialogueHost({ projectPath, gateway });
    openHosts.push(host);

    const sessionId = 'sess-concurrent-new';
    const [r1, r2, r3] = await Promise.all([
      host.ports.setNativeWorkbenchMode!({ projectPath, sessionId, state: 'execution' }),
      host.ports.setNativeWorkbenchMode!({ projectPath, sessionId, state: 'execution' }),
      host.ports.readNativeWorkbench!({ projectPath, sessionId }),
    ]);
    expect(r1.state).toBe('execution');
    expect(r2.state).toBe('execution');
    expect(r3 === undefined || r3.sessionId === sessionId).toBe(true);

    const db = new Database(
      path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const maps = db
        .prepare(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='session' AND business_id=?",
        )
        .all(projectPath, sessionId) as Array<{ conversation_id: string }>;
      const convs = db.prepare('SELECT id FROM conversations').all() as Array<{ id: number }>;
      expect(maps).toHaveLength(1);
      expect(convs).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('Item 4A + 5 + 7: durable mid-run steering survives across multi-tool steps & HTTP retry; turnRequestId projected; unknown model does not fake 200K windowTokens', async () => {
    const projectPath = createProjectFixture('p1m1-steering-window-');
    const sessionId = 'sess-multi-step-steer';
    const seenMessagesByAttempt: string[] = [];
    let attempt = 0;

    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        attempt += 1;
        seenMessagesByAttempt.push(JSON.stringify(call.payload.request.messages));
        if (attempt === 1) {
          return {
            model: call.payload.ref.modelId,
            text: 'Step 1 calling tool',
            toolCalls: [{ id: 'tc-1', name: 'probe_tool', arguments: '{}' }],
            finishReason: 'tool_use',
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          };
        }
        if (attempt === 2) {
          // Simulate step 2 calling a SECOND tool after receiving mid-run steering
          return {
            model: call.payload.ref.modelId,
            text: 'Step 2 calling second tool',
            toolCalls: [{ id: 'tc-2', name: 'probe_tool', arguments: '{}' }],
            finishReason: 'tool_use',
            usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
          };
        }
        return {
          model: call.payload.ref.modelId,
          text: 'Final step 3 complete',
          finishReason: 'stop',
          usage: { promptTokens: 60, completionTokens: 15, totalTokens: 75 },
        };
      },
    });
    // Ensure unknown model has no verifiedContextWindow (must NOT report synthetic 200_000!)
    gateway.ensureModel({ keyId: 'k-custom', modelId: 'totally-unknown-custom-xyz' });
    const entry = gateway.models.getModel('k-custom', 'totally-unknown-custom-xyz') as
      | {
          contextWindow?: number;
          verifiedContextWindow?: number;
        }
      | undefined;
    expect(entry?.contextWindow).toBe(200_000);
    expect(entry?.verifiedContextWindow).toBeUndefined();

    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: (ref) => ({
        keyId: ref?.keyId ?? 'k-custom',
        modelId: ref?.modelId ?? 'totally-unknown-custom-xyz',
        protocol: 'openai-compatible',
        capability: 'text',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'test-key',
      }),
    });
    openHosts.push(host);

    const events: Array<PiNativeTurnEvent & { turnRequestId?: string }> = [];
    let toolCallCount = 0;
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId,
        requestId: 'req-turn-undo-42',
        modelRef: { keyId: 'k-custom', modelId: 'totally-unknown-custom-xyz' },
        userContent: 'Begin multi-step run',
        permissionMode: 'readonly',
        tools: [
          {
            id: 'probe_tool',
            description: 'Probe',
            parametersJson: { type: 'object', properties: {} },
          },
        ],
        abort: new AbortController().signal,
        onEvent: (ev) => events.push(ev as PiNativeTurnEvent & { turnRequestId?: string }),
      },
      async () => {
        toolCallCount += 1;
        if (toolCallCount === 1) {
          getDefaultRunSteeringManager().enqueue(sessionId, {
            projectPath,
            text: '务必保持悬疑冷色调收尾',
          });
        }
        return { output: `probe-result-${toolCallCount}` };
      },
    );

    expect(result.status, JSON.stringify(result)).toBe('completed');
    expect(seenMessagesByAttempt).toHaveLength(3);
    // Item 4A: steering appears in Step 2 AND survives durably into Step 3 (multi-tool step persistence!)
    expect(seenMessagesByAttempt[1]).toContain('务必保持悬疑冷色调收尾');
    expect(seenMessagesByAttempt[2]).toContain('务必保持悬疑冷色调收尾');

    // Item 5: projected assistant events carry turnRequestId === originalRequestId
    const assistantEvents = events.filter((e) => e.kind === 'assistant');
    expect(assistantEvents).toHaveLength(3);
    for (const ev of assistantEvents) {
      expect(ev.turnRequestId).toBe('req-turn-undo-42');
    }

    // Item 7: unknown model emits windowTokens: null (never polluted by 200_000 structural default)
    const contextEvents = events.filter((e) => e.kind === 'context_usage');
    expect(contextEvents.length).toBeGreaterThanOrEqual(3);
    for (const ev of contextEvents) {
      if (ev.kind === 'context_usage') {
        expect(ev.windowTokens).toBeNull();
      }
    }
  });

  it('Item 6: all-ages project readFileHandler & searchHandler strip [ADULT_ONLY] multi-line blocks; R18 project preserves them', async () => {
    const allAgesDir = createProjectFixture('p1m1-all-ages-', { adult: false });
    const adultDir = createProjectFixture('p1m1-r18-', { adult: true });
    const content = [
      '公开线索第一行',
      '',
      '[ADULT_ONLY]',
      '绝密R18隐藏词条XYZ',
      '[/ADULT_ONLY]',
      '',
      '公开线索尾行',
    ].join('\n');
    writeFileSync(path.join(allAgesDir, 'materials', 'notes.md'), content, 'utf-8');
    writeFileSync(path.join(adultDir, 'materials', 'notes.md'), content, 'utf-8');

    const authorRc: NativeReadContext = {
      version: 1,
      pov: { kind: 'author' },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'unbounded' },
      presentationOrder: { orderedEpisodeIds: [], orderedChapterIds: [] },
      contextSha256: 'b'.repeat(64),
    } as unknown as NativeReadContext;

    const abort = new AbortController().signal;
    const allAgesRead = await readFileHandler({
      params: { filePath: 'materials/notes.md' },
      projectDir: allAgesDir,
      sessionId: 's1',
      abort,
      readContext: authorRc,
    });
    expect(allAgesRead.output).toContain('公开线索第一行');
    expect(allAgesRead.output).not.toContain('绝密R18隐藏词条XYZ');

    const allAgesSearch = await searchHandler({
      params: { query: '绝密R18隐藏词条XYZ' },
      projectDir: allAgesDir,
      sessionId: 's1',
      abort,
      readContext: authorRc,
    });
    expect(allAgesSearch.output).not.toContain('绝密R18隐藏词条XYZ');
    expect(allAgesSearch.metadata?.count).toBe(0);

    const adultRead = await readFileHandler({
      params: { filePath: 'materials/notes.md' },
      projectDir: adultDir,
      sessionId: 's2',
      abort,
      readContext: authorRc,
    });
    expect(adultRead.output).toContain('绝密R18隐藏词条XYZ');

    const adultSearch = await searchHandler({
      params: { query: '绝密R18隐藏词条XYZ' },
      projectDir: adultDir,
      sessionId: 's2',
      abort,
      readContext: authorRc,
    });
    expect(adultSearch.output).toContain('绝密R18隐藏词条XYZ');
    expect(adultSearch.metadata?.count).toBe(1);

    // P1 #1 / Round 8 dual_track_hybrid authoritative ceiling regression:
    // 1) R18 readContext reading a public chapter MUST strip [ADULT_ONLY] & stamp allowAdult=false
    // 2) R18 readContext reading an internal_unlocked R18 chapter keeps [ADULT_ONLY]
    // 3) Untargeted / public / missing readContext querying an R18 chapter MUST NEVER elevate allowAdult to true (Fail-Closed)
    const hybridDir = createProjectFixture('p1m1-hybrid-');
    writeFileSync(
      path.join(hybridDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf-8',
    );
    writeFileSync(
      path.join(hybridDir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch-public': { distributionMode: 'public_platform' },
        'ch-r18': { distributionMode: 'internal_unlocked' },
      }),
      'utf-8',
    );
    writeFileSync(
      path.join(hybridDir, 'chapters', 'ch-public.md'),
      content.replace('绝密R18隐藏词条XYZ', '公开章偷藏R18段'),
      'utf-8',
    );
    writeFileSync(
      path.join(hybridDir, 'chapters', 'ch-r18.md'),
      content.replace('绝密R18隐藏词条XYZ', '解锁章合法R18段'),
      'utf-8',
    );

    const r18TargetedRc = {
      ...authorRc,
      target: { chapterId: 'ch-r18' },
    } as unknown as NativeReadContext;
    const hybridPubRead = await readFileHandler({
      params: { filePath: 'chapters/ch-public.md' },
      projectDir: hybridDir,
      sessionId: 's-hyb',
      abort,
      readContext: r18TargetedRc,
    });
    expect(hybridPubRead.output).toContain('公开线索第一行');
    expect(hybridPubRead.output).not.toContain('公开章偷藏R18段');

    const hybridPubExec = await handleToolExecute({
      toolId: 'read_file',
      params: { filePath: 'chapters/ch-public.md' },
      projectDir: hybridDir,
      sessionId: 's-hyb',
      abort,
      readContext: r18TargetedRc,
    });
    expect(
      (hybridPubExec as unknown as Record<symbol, unknown>)[
        Symbol.for('closure.authoritativeAllowAdult')
      ],
    ).toBe(false);

    // Legitimate R18 target session reading ch-r18 keeps [ADULT_ONLY]
    const hybridR18Read = await readFileHandler({
      params: { filePath: 'chapters/ch-r18.md' },
      projectDir: hybridDir,
      sessionId: 's-hyb',
      abort,
      readContext: r18TargetedRc,
    });
    expect(hybridR18Read.output).toContain('解锁章合法R18段');

    // Untargeted whole-book readContext reading ch-r18 MUST be blocked by dual-track gate (never elevated)
    const hybridUntargetedR18Read = await readFileHandler({
      params: { filePath: 'chapters/ch-r18.md' },
      projectDir: hybridDir,
      sessionId: 's-hyb',
      abort,
      readContext: authorRc,
    });
    expect(hybridUntargetedR18Read.metadata?.ok).toBe(false);
    expect(hybridUntargetedR18Read.output).not.toContain('解锁章合法R18段');

    // Missing readContext on dual_track_hybrid stays Fail-Closed (allowAdult=false) even when querying ch-r18
    const hybridR18Exec = await handleToolExecute({
      toolId: 'read_file',
      params: { filePath: 'chapters/ch-r18.md' },
      projectDir: hybridDir,
      sessionId: 's-hyb',
      abort,
    });
    expect(
      (hybridR18Exec as unknown as Record<symbol, unknown>)[
        Symbol.for('closure.authoritativeAllowAdult')
      ],
    ).toBe(false);

    const hybridChPubExec = await handleToolExecute({
      toolId: 'list_files',
      params: { chapterId: 'ch-public' },
      projectDir: hybridDir,
      sessionId: 's-hyb',
      abort,
    });
    expect(
      (hybridChPubExec as unknown as Record<symbol, unknown>)[
        Symbol.for('closure.authoritativeAllowAdult')
      ],
    ).toBe(false);

    const hybridChR18Exec = await handleToolExecute({
      toolId: 'list_files',
      params: { chapterId: 'ch-r18' },
      projectDir: hybridDir,
      sessionId: 's-hyb',
      abort,
    });
    expect(
      (hybridChR18Exec as unknown as Record<symbol, unknown>)[
        Symbol.for('closure.authoritativeAllowAdult')
      ],
    ).toBe(false);

    const hybridSearch = await searchHandler({
      params: { query: 'R18段' },
      projectDir: hybridDir,
      sessionId: 's-hyb',
      abort,
      readContext: r18TargetedRc,
    });
    expect(hybridSearch.output).not.toContain('公开章偷藏R18段');
    expect(hybridSearch.output).toContain('解锁章合法R18段');
  });

  it('Item 10: wrapPreWriteBackupExecutor evaluates live permissionMode dynamically and classifies via classifyTool', async () => {
    const projectPath = createProjectFixture('p1m1-prewrite-dyn-');
    const flushSpy = vi
      .spyOn(backupScheduler, 'flushProjectBackupNow')
      .mockResolvedValue(undefined as never);

    expect(isLikelyReadonlyToolName('recall_story')).toBe(true);
    expect(isLikelyReadonlyToolName('ask_author')).toBe(true);
    expect(isLikelyReadonlyToolName('chapter_write')).toBe(false);
    expect(isLikelyReadonlyToolName('write_chapter')).toBe(false);

    let liveMode = 'discussion';
    const wrapped = wrapPreWriteBackupExecutor({
      projectPath,
      permissionMode: 'discussion',
      resolvePermissionMode: () => liveMode,
      executeTool: async () => ({ output: 'ok' }),
    });

    // Readonly tool and mutating tool while in discussion -> no checkpoint
    await wrapped({
      callId: 'c1',
      toolName: 'recall_story',
      args: {},
      sourceMessageId: 'm1',
      callIndex: 0,
    });
    await wrapped({
      callId: 'c2',
      toolName: 'chapter_write',
      args: {},
      sourceMessageId: 'm1',
      callIndex: 1,
    });
    expect(flushSpy).not.toHaveBeenCalled();

    // Mid-turn workbench_request_execution grants execution dynamically
    liveMode = 'execution';
    // Dry-run / preview calls stay readonly -> still no checkpoint
    await wrapped({
      callId: 'c3',
      toolName: 'world_table_mutate',
      args: { dryRun: true },
      sourceMessageId: 'm2',
      callIndex: 0,
    });
    await wrapped({
      callId: 'c4',
      toolName: 'safe_entity_rename',
      args: { action: 'preview' },
      sourceMessageId: 'm2',
      callIndex: 1,
    });
    expect(flushSpy).not.toHaveBeenCalled();

    // First real write triggers checkpoint once; second write deduplicates
    await wrapped({
      callId: 'c5',
      toolName: 'chapter_write',
      args: { chapterId: 'ch-1' },
      sourceMessageId: 'm2',
      callIndex: 2,
    });
    await wrapped({
      callId: 'c6',
      toolName: 'write_file',
      args: { filePath: 'a.md' },
      sourceMessageId: 'm2',
      callIndex: 3,
    });
    expect(flushSpy).toHaveBeenCalledTimes(1);
  });

  it('Item 3 & 9 static contract: agentIpc installs style injector and emits data.message on recovery failures', () => {
    const src = readFileSync(path.join(process.cwd(), 'main/ipc/agentIpc.ts'), 'utf-8');
    expect(src).toContain('installStyleRevisionPairsChainArtifactInjector(runtime);');
    // Chapter-chain error payload uses data: { message } rather than bare top-level error
    expect(src).not.toContain("error: res.errors?.join('; ') || 'chapter-chain-resume-failed'");
    expect(src).toContain('data: { message: msg }');
    expect(src).toContain('nativeDialoguePorts.setNativeWorkbenchMode');
  });
});
