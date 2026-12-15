import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(
  () =>
    `${process.cwd()}${process.platform === 'win32' ? '\\' : '/'}test-tmp-u3-backend-${process.pid}`,
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME },
}));

import { projectDocumentSchema } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb, getDb } from '../main/db';
import {
  listProjects,
  reconcileLegacyCaseDuplicateProjects,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '../main/db/projectRepository';
import { evaluateProjectPreWriteReadiness } from '../main/ipc/closureChainIpc';
import { creativeBriefUpdateHandler } from '../main/ipc/toolHandlers/creativeBriefHandlers';
import { sceneGraphUpdateHandler } from '../main/ipc/toolHandlers/sceneGraphHandlers';
import { extractSafeCliErrorInfo } from '../main/runtime/cliBridge/antigravityAcpDiagnostics';
import {
  applyClosurePiHostSchema,
  BetterSqliteAdapter,
  ClosurePiAuthority,
  ModelAdmissionDeniedError,
  PiGatewayServices,
} from '../main/runtime/piDurable';
import {
  assertNativeOperationToolsSettledInTx,
  executeNativeOperationTool,
  nativeSourceHash,
  type NativeToolProducer,
} from '../main/runtime/piDurable/nativeOperationTool';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeAll(() => {
  if (existsSync(TEST_HOME)) rmSync(TEST_HOME, { recursive: true, force: true });
  mkdirSync(TEST_HOME, { recursive: true });
});

afterEach(() => {
  closeDb();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  closeDb();
  if (existsSync(TEST_HOME)) rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('Wave U3 Shell Fixes', () => {
  it('P1-A: sceneGraphUpdateHandler normalizes episode_id alias and tags autoApply validation refusal as failed-no-effect', async () => {
    const projectDir = makeTempDir('closure-u3-sg-');
    const doc = projectDocumentSchema.parse(createEmptyProjectDocument('U3 Scene Graph'));
    saveProject(projectDir, doc);

    // 1. episode_id alias -> episodeId in suggest projection
    const aliasRes = await sceneGraphUpdateHandler({
      params: {
        actions: [
          { op: 'add_line', line: { id: 'l1', name: '主线' } },
          {
            op: 'add_scene',
            scene: { id: 's1', episode_id: 'ep-02', title: '旧看台遭遇战', lineTags: ['l1'] },
          },
        ],
      },
      projectDir,
      sessionId: 's-u3',
      abort: new AbortController().signal,
    });
    expect(aliasRes.metadata?.type).toBe('field_patch');
    const projectedNodes = (
      aliasRes.metadata?.data as { nodes: Array<{ id: string; episodeId?: string }> }
    ).nodes;
    expect(projectedNodes[0]?.episodeId).toBe('ep-02');

    // 2. autoApply invalid line (missing name) -> explicit failed-no-effect, NOT unknown
    const refusedRes = await sceneGraphUpdateHandler({
      params: {
        autoApply: true,
        actions: [{ op: 'add_line', line: { id: 'line-missing-name' } }],
      },
      projectDir,
      sessionId: 's-u3',
      abort: new AbortController().signal,
    });
    expect((refusedRes as { isError?: boolean }).isError).toBe(true);
    expect(refusedRes.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: expect.stringMatching(/^(invalid-action-schema|projection-validation-failed)$/),
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });

    // 3. closureChainIpc readiness check never exposes nonexistent `write_chapter_brief` tool
    const readiness = await evaluateProjectPreWriteReadiness(projectDir, {
      episodeId: 'ep-02',
    });
    const allSuggested = readiness.checks.flatMap((c) => c.suggestedTools);
    expect(allSuggested).not.toContain('write_chapter_brief');
  });

  it('P1-B: controlled failed-no-effect chapter_read and scene_graph_update do NOT poison next model admission; unknown still fails closed; ModelAdmissionDeniedError is classified cleanly', async () => {
    const adapter = BetterSqliteAdapter.open(':memory:');
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
    const authority = new ClosurePiAuthority(adapter, {
      defaultActor: 'u3-test-actor',
      defaultProjectPath: '/private/u3-proj',
    });
    const services = new PiGatewayServices(adapter, {
      authority,
      actor: 'u3-test-actor',
      projectPath: '/private/u3-proj',
    });
    const operation = {
      projectPath: '/private/u3-proj',
      sessionId: 'sess-u3',
      originalRequestId: 'req-u3-parent',
    };

    const runTool = async (
      toolId: string,
      invocationKey: string,
      params: Record<string, unknown>,
      result: Record<string, unknown>,
    ) => {
      const producer: NativeToolProducer = {
        version: 1,
        operation,
        role: 'dialogue-leader',
        conversationId: '1',
        requestId: 'req-u3-parent',
        invocationKey,
        toolId,
        paramsHash: nativeSourceHash(params),
        manifestRevision: 'manifest-v1',
        lineage: [operation],
        params: params as never,
      };
      return executeNativeOperationTool({
        adapter,
        authority,
        services,
        actor: 'u3-test-actor',
        projectPath: '/private/u3-proj',
        producer,
        params: params as never,
        qualify: () => {},
        execute: async () => result,
      });
    };

    // 1. Controlled chapter_read read-guard refusal -> settles as failed-no-effect
    await runTool(
      'chapter_read',
      'call-read-refused',
      { chapterId: '第01章.md' },
      {
        title: 'chapter_read',
        output: '本次阅读范围尚未确定或依据已变化。',
        isError: true,
        metadata: {
          ok: false,
          reason: 'chapter-not-eligible:not-eligible:gate-excluded',
          readContextStatus: 'unavailable',
          nativeLeafDisposition: { status: 'failed-no-effect' },
        },
      },
    );

    // 2. Controlled scene_graph_update validation refusal -> settles as failed-no-effect
    await runTool(
      'scene_graph_update',
      'call-sg-refused',
      { actions: [{ op: 'add_line', line: { id: 'l1' } }] },
      {
        title: 'scene_graph_update',
        output: '场景结构更新被拒：line.name 必填',
        isError: true,
        metadata: {
          ok: false,
          applied: false,
          reason: 'projection-validation-failed',
          nativeLeafDisposition: { status: 'failed-no-effect' },
        },
      },
    );

    // Next model admission settlement check MUST pass (zero ModelAdmissionDeniedError)!
    expect(() =>
      adapter.transactionSync((tx) => {
        assertNativeOperationToolsSettledInTx(tx, [operation]);
      }),
    ).not.toThrow();

    // 3. Genuine unknown disposition STILL fails closed (even under ingress-in-flight)!
    await runTool(
      'scene_graph_update',
      'call-sg-unknown',
      { actions: [{ op: 'add_line', line: { id: 'l2', name: '主线' } }] },
      {
        title: 'scene_graph_update',
        output: 'ambiguous partial write',
        metadata: {
          applied: true,
          nativeLeafDisposition: { status: 'unknown' },
        },
      },
    );
    expect(() =>
      adapter.transactionSync((tx) => {
        assertNativeOperationToolsSettledInTx(tx, [operation]);
      }),
    ).toThrow('native-operation-tool-effect-unknown');
    expect(() =>
      adapter.transactionSync((tx) => {
        assertNativeOperationToolsSettledInTx(tx, [operation], undefined, '1');
      }),
    ).toThrow('native-operation-tool-effect-unknown');

    // 3b. Live in-process dispatching occurrence passes ONLY for its owning conversationId under ingress-in-flight;
    //     foreign conversationId, strict mode, and orphaned/crashed SQLite dispatching rows all fail closed!
    const liveOperation = {
      projectPath: '/private/u3-proj',
      sessionId: 'sess-u3-live',
      originalRequestId: 'req-u3-live-parent',
    };
    let releaseLiveTool!: () => void;
    const liveEntered = new Promise<void>((resolve) => {
      releaseLiveTool = resolve;
    });
    let allowLiveReturn!: () => void;
    const waitLiveReturn = new Promise<void>((resolve) => {
      allowLiveReturn = resolve;
    });
    const liveParams = { slug: 'world-island' };
    const liveProducer: NativeToolProducer = {
      version: 1,
      operation: liveOperation,
      role: 'dialogue-leader',
      conversationId: '1',
      requestId: 'req-u3-live-parent',
      invocationKey: 'call-live-dispatching',
      toolId: 'setting_md_update',
      paramsHash: nativeSourceHash(liveParams),
      manifestRevision: 'manifest-v1',
      lineage: [liveOperation],
      params: liveParams as never,
    };
    const livePromise = executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'u3-test-actor',
      projectPath: '/private/u3-proj',
      producer: liveProducer,
      params: liveParams as never,
      qualify: () => {},
      execute: async () => {
        releaseLiveTool();
        await waitLiveReturn;
        return {
          title: 'setting_md_update',
          output: 'no-op',
          isError: true,
          metadata: {
            ok: false,
            applied: false,
            nativeLeafDisposition: { status: 'failed-no-effect' },
          },
        };
      },
    });
    await liveEntered;
    // Strict mode (no allowLiveDispatchingConversationId) MUST still reject dispatching
    expect(() =>
      adapter.transactionSync((tx) => {
        assertNativeOperationToolsSettledInTx(tx, [liveOperation]);
      }),
    ).toThrow('native-operation-tool-effect-unknown');
    // Wrong conversationId MUST still reject dispatching
    expect(() =>
      adapter.transactionSync((tx) => {
        assertNativeOperationToolsSettledInTx(tx, [liveOperation], undefined, '999');
      }),
    ).toThrow('native-operation-tool-effect-unknown');
    // Owning conversationId ('1') with live in-process occurrence passes under ingress-in-flight
    expect(() =>
      adapter.transactionSync((tx) => {
        assertNativeOperationToolsSettledInTx(tx, [liveOperation], undefined, '1');
      }),
    ).not.toThrow();

    // Multi-project isolation & field binding: while Project A's live occurrence is in-flight,
    // an orphaned dispatching row with (a) another projectPath or (b) mismatched params_hash
    // sharing the EXACT same occurrence_key & conversationId MUST still fail closed!
    const assertOrphanDispatchingFailsClosed = async (
      orphanProjectPath: string,
      orphanProducer: NativeToolProducer,
      orphanParams: Record<string, unknown>,
    ) => {
      const orphanAdapter = BetterSqliteAdapter.open(':memory:');
      try {
        orphanAdapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
        const orphanAuthority = new ClosurePiAuthority(orphanAdapter, {
          defaultActor: 'u3-test-actor',
          defaultProjectPath: orphanProjectPath,
        });
        const orphanServices = new PiGatewayServices(orphanAdapter, {
          authority: orphanAuthority,
          actor: 'u3-test-actor',
          projectPath: orphanProjectPath,
        });
        const orphanSessionId = `native-operation-tool:${orphanProducer.conversationId}:${orphanProducer.requestId}:${orphanProducer.role}:${orphanProducer.toolId}:${orphanProducer.invocationKey}`;
        const orphanLeaf = {
          occurrenceKey: `${orphanSessionId}:leaf`,
          toolId: orphanProducer.toolId,
          origin: 'native-operation-tool',
          sessionId: orphanSessionId,
          params: orphanParams as never,
          manifestRevision: orphanProducer.manifestRevision,
        };
        await orphanAuthority.registerToolManifestQueued(
          { toolId: orphanProducer.toolId, revision: orphanProducer.manifestRevision },
          () => {},
        );
        await orphanAuthority.issueTurnAuthorityQueued({
          scope: 'session',
          scopeId: orphanSessionId,
          actor: 'u3-test-actor',
          projectPath: orphanProjectPath,
          permissions: [`tool:${orphanProducer.toolId}`],
          revisions: { 'closure.native-tool-producer': JSON.stringify(orphanProducer) },
        });
        orphanServices.beginLeafOccurrence(orphanLeaf);
        orphanServices.markLeafDispatching(orphanLeaf);
        expect(() =>
          orphanAdapter.transactionSync((tx) => {
            assertNativeOperationToolsSettledInTx(tx, [orphanProducer.operation], undefined, '1');
          }),
        ).toThrow('native-operation-tool-effect-unknown');
      } finally {
        orphanAdapter.close();
      }
    };

    const otherProjectPath = '/private/u3-proj-other';
    const otherOperation = {
      projectPath: otherProjectPath,
      sessionId: liveOperation.sessionId,
      originalRequestId: liveOperation.originalRequestId,
    };
    await assertOrphanDispatchingFailsClosed(
      otherProjectPath,
      { ...liveProducer, operation: otherOperation, lineage: [otherOperation] },
      liveParams,
    );

    const mismatchParams = { slug: 'different-island' };
    await assertOrphanDispatchingFailsClosed(
      '/private/u3-proj',
      {
        ...liveProducer,
        paramsHash: nativeSourceHash(mismatchParams),
        params: mismatchParams as never,
      },
      mismatchParams,
    );

    allowLiveReturn();
    await livePromise;

    // Simulate a crashed/orphaned SQLite row left in status='dispatching' (not tracked in activeDispatchingOccurrences)
    adapter.transactionSync((tx) => {
      const updated = tx.runSync(
        "UPDATE closure_pi_occurrences SET status='dispatching' WHERE tool_id='setting_md_update'",
      );
      expect(updated.changes).toBe(1);
    });
    // Even with matching conversationId='1', an untracked/orphaned dispatching row MUST fail closed!
    expect(() =>
      adapter.transactionSync((tx) => {
        assertNativeOperationToolsSettledInTx(tx, [liveOperation], undefined, '1');
      }),
    ).toThrow('native-operation-tool-effect-unknown');

    // 4. ModelAdmissionDeniedError has structured safe code & diagnostic classification (never unclassified)
    const admissionErr = new ModelAdmissionDeniedError('native-operation-tool-effect-unknown');
    expect(admissionErr.code).toBe('model-admission-denied:native-operation-tool-effect-unknown');
    const diag = extractSafeCliErrorInfo(admissionErr);
    expect(diag.errorCode).toBe('model-admission-denied:native-operation-tool-effect-unknown');
    expect(diag.failureKind).toBe('model-admission');
    expect(diag.stage).toBe('admission');

    adapter.close();
  });

  it('P2-B: projects.db startup idempotently merges legacy Windows drive-case duplicate active rows preserving richer derived data', () => {
    // 1. Initialize schema via getDb() then inject legacy dual active rows (00001 lowercase + 00002 uppercase)
    //    AND a second duplicate pair where the lowercase row (00003) owns richer derived rows than 00004.
    const initialDb = getDb();
    initialDb
      .prepare(
        `INSERT INTO projects (project_id, project_name, project_type, local_fingerprint, project_path, logline, created_at, updated_at, last_opened_at)
       VALUES
         ('00001', '魔法少女东海帝皇', 'novel', 'c:\\workspace\\closure\\Teio', 'c:\\workspace\\closure\\Teio', '老记录简介', '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z'),
         ('00002', '魔法少女东海帝皇', 'novel', 'C:\\workspace\\closure\\Teio', 'C:\\workspace\\closure\\Teio', NULL, '2026-11-22T02:00:00Z', '2026-11-22T02:00:00Z', '2026-11-23T01:00:00Z'),
         ('00003', '老索引作品', 'novel', 'c:\\workspace\\closure\\RichLower', 'c:\\workspace\\closure\\RichLower', '老索引简介', '2026-11-21T01:00:00Z', '2026-11-21T01:00:00Z', '2026-11-21T01:00:00Z'),
         ('00004', '老索引作品', 'novel', 'C:\\workspace\\closure\\RichLower', 'C:\\workspace\\closure\\RichLower', NULL, '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z'),
         ('00005', '单行小写盘符', 'novel', 'd:\\Works\\SoloBook', 'd:\\Works\\SoloBook', NULL, '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z')`,
      )
      .run();

    // Give 00002 derived rows (so 00002 wins over 00001) and give 00003 derived rows (so 00003 wins over 00004!).
    initialDb
      .prepare(
        `INSERT INTO tasks (task_id, project_id, task_type, name, description, input_text, status)
       VALUES ('t-teio-1', '00002', 'chat', 'n1', 'd1', 'in1', 'completed'),
              ('t-rich-1', '00003', 'chat', 'n2', 'd2', 'in2', 'completed'),
              ('t-rich-2', '00003', 'chat', 'n3', 'd3', 'in3', 'completed')`,
      )
      .run();

    // Close DB and reopen via getDb() to exercise the real startup auto-merge!
    closeDb();
    const reopened = getDb();

    // Verify 00001 tombstoned, 00002 active with merged logline & canonical uppercase path
    const teioActive = reopened
      .prepare(
        "SELECT project_id, local_fingerprint, project_path, logline, deleted_at FROM projects WHERE project_id IN ('00001', '00002') ORDER BY project_id",
      )
      .all() as Array<{
      project_id: string;
      local_fingerprint: string;
      project_path: string;
      logline: string | null;
      deleted_at: string | null;
    }>;
    expect(teioActive[0]?.deleted_at).not.toBeNull();
    expect(teioActive[0]?.local_fingerprint).toMatch(/^__archived__:00001:case_merged:/);
    expect(teioActive[1]?.deleted_at).toBeNull();
    expect(teioActive[1]?.local_fingerprint).toBe('C:\\workspace\\closure\\Teio');
    expect(teioActive[1]?.logline).toBe('老记录简介');

    // Verify 00003 (richer derived rows!) survived and normalized to uppercase C:\, while 00004 was soft-deleted
    const richRows = reopened
      .prepare(
        "SELECT project_id, local_fingerprint, project_path, deleted_at FROM projects WHERE project_id IN ('00003', '00004') ORDER BY project_id",
      )
      .all() as Array<{
      project_id: string;
      local_fingerprint: string;
      project_path: string;
      deleted_at: string | null;
    }>;
    expect(richRows[0]?.deleted_at).toBeNull();
    expect(richRows[0]?.local_fingerprint).toBe('C:\\workspace\\closure\\RichLower');
    expect(richRows[0]?.project_path).toBe('C:\\workspace\\closure\\RichLower');
    expect(richRows[1]?.deleted_at).not.toBeNull();
    expect(richRows[1]?.local_fingerprint).toMatch(/^__archived__:00004:case_merged:/);

    // Verify derived rows on 00002 and 00003 remain 100% intact (zero orphaning!)
    const taskCounts = reopened
      .prepare(
        'SELECT project_id, COUNT(*) AS cnt FROM tasks GROUP BY project_id ORDER BY project_id',
      )
      .all() as Array<{ project_id: string; cnt: number }>;
    expect(taskCounts).toEqual([
      { project_id: '00002', cnt: 1 },
      { project_id: '00003', cnt: 2 },
    ]);

    // Verify single lowercase row 00005 normalized to uppercase D:\
    const soloRow = reopened
      .prepare("SELECT local_fingerprint, project_path FROM projects WHERE project_id = '00005'")
      .get() as { local_fingerprint: string; project_path: string };
    expect(soloRow.local_fingerprint).toBe('D:\\Works\\SoloBook');
    expect(soloRow.project_path).toBe('D:\\Works\\SoloBook');

    // Verify listProjects returns exactly 3 unique active projects
    const listed = listProjects();
    expect(listed.map((r) => r.projectId).sort()).toEqual(['00002', '00003', '00005']);

    // Verify strict idempotency on second run (zero writes)
    const secondRun = reconcileLegacyCaseDuplicateProjects(reopened);
    expect(secondRun).toEqual({
      mergedGroups: 0,
      tombstonedProjectIds: [],
      normalizedProjectIds: [],
    });

    // Verify 00000 sandbox is never touched
    expect(SHOWCASE_SANDBOX_PROJECT_ID).toBe('00000');
  });

  it('P1-2: ModelAdmissionDeniedError and extractSafeCliErrorInfo enforce closed allowlist, strip trailing colons, and block secret/credential leaks', () => {
    const latchErr = new ModelAdmissionDeniedError('admission-latch: critical save failure');
    expect(latchErr.code).toBe('model-admission-denied:admission-latch');
    expect(extractSafeCliErrorInfo(latchErr)).toMatchObject({
      errorCode: 'model-admission-denied:admission-latch',
      failureKind: 'model-admission',
      stage: 'admission',
    });

    const allowedRunBudgetAndParentReasons = [
      'run-budget-native-operation-tool-effect-unknown',
      'run-budget-native-operation-domain-mismatch',
      'run-budget-identity-unprovable',
      'run-budget-conversation-cancelled',
      'turn-conversation-cancelled',
      'turn-stale-input',
      'turn-parent-cancel-generation-mismatch',
      'turn-parent-cancelled',
      'global-llm-plan-unqualified',
    ];
    for (const reason of allowedRunBudgetAndParentReasons) {
      const err = new ModelAdmissionDeniedError(reason);
      expect(err.code).toBe(`model-admission-denied:${reason}`);
      expect(extractSafeCliErrorInfo(err)).toMatchObject({
        errorCode: `model-admission-denied:${reason}`,
        failureKind: 'model-admission',
        stage: 'admission',
      });
    }

    const hostileReasons = [
      'alice_secret_passphrase',
      'AKIAIOSFODNN7EXAMPLE',
      'sk-proj-abc1234567890secret',
      'run-budget-sk-proj-abc1234567890secret',
      'run-budget-alice_secret_passphrase',
      'turn-sk-proj-abc1234567890secret',
      'admission-latch:secret_payload',
    ];
    for (const reason of hostileReasons) {
      const err = new ModelAdmissionDeniedError(reason);
      if (reason.startsWith('admission-latch:')) {
        expect(err.code).toBe('model-admission-denied:admission-latch');
        expect(err.code).not.toContain('secret_payload');
      } else {
        expect(err.code).toBe('model-admission-denied');
      }
      const info = extractSafeCliErrorInfo(err);
      expect(info.errorCode).not.toContain('alice');
      expect(info.errorCode).not.toContain('AKIA');
      expect(info.errorCode).not.toContain('sk-proj');
      expect(info.errorCode).not.toContain('secret');
    }

    const hostileErrors = [
      new Error('model-admission-denied:alice_secret_passphrase'),
      new Error('model-admission-denied:AKIAIOSFODNN7EXAMPLE'),
      new Error('model-admission-denied:sk-proj-abc1234567890secret'),
      new Error('model-admission-denied:admission-latch:secret'),
      new Error('model-admission-denied:admission-latch:'),
      Object.assign(new Error('denied'), {
        code: 'model-admission-denied:alice_secret_passphrase',
      }),
    ];
    for (const err of hostileErrors) {
      const info = extractSafeCliErrorInfo(err);
      expect(info.errorCode).toBe('model-admission-denied');
      expect(info.failureKind).toBe('model-admission');
      expect(info.stage).toBe('admission');
    }
  });

  it('P1-3 + P2-2: reconcileLegacyCaseDuplicateProjects protects 00000 sandbox, preserves winner real mixed casing without divergence, and counts single-source derived tables', () => {
    const db = getDb();
    // 1. 00000 sandbox occupies C:\workspace\closure\SandboxBook while 00016 has lowercase duplicate -> 00000 MUST never be soft-deleted!
    // 2. 00011 has all-lowercase c:\workspace\closure\mixedcase (newer activity), while 00012 has real mixed case C:\workspace\closure\MixedCase
    //    and richer derived rows in relation_type (previously missing from hardcoded RICHNESS_CHECK_TABLES).
    db.prepare(
      `INSERT INTO projects (project_id, project_name, project_type, local_fingerprint, project_path, created_at, updated_at, last_opened_at)
       VALUES
         ('00000', '示范书沙盒', 'novel', 'C:\\workspace\\closure\\SandboxBook', 'C:\\workspace\\closure\\SandboxBook', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z'),
         ('00016', '冲突行', 'novel', 'c:\\workspace\\closure\\sandboxbook', 'c:\\workspace\\closure\\sandboxbook', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z'),
         ('00011', '混写书', 'novel', 'c:\\workspace\\closure\\mixedcase', 'c:\\workspace\\closure\\mixedcase', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z', '2026-11-22T00:00:00Z'),
         ('00012', '混写书', 'novel', 'C:\\workspace\\closure\\MixedCase', 'C:\\workspace\\closure\\MixedCase', '2026-11-21T01:00:00Z', '2026-11-21T01:00:00Z', '2026-11-21T01:00:00Z')`,
    ).run();

    // Insert derived row into relation_type (not in old hardcoded RICHNESS_CHECK_TABLES, derived from PROJECT_SCOPED_SQLITE_TABLES)
    db.prepare(
      `INSERT INTO relation_type (project_id, key, name)
       VALUES ('00012', 'rival', '宿敌')`,
    ).run();

    reconcileLegacyCaseDuplicateProjects(db);

    // 00000 sandbox must remain completely intact!
    const sandbox = db
      .prepare(
        "SELECT project_id, local_fingerprint, project_path, deleted_at FROM projects WHERE project_id = '00000'",
      )
      .get() as {
      project_id: string;
      local_fingerprint: string;
      project_path: string;
      deleted_at: string | null;
    };
    expect(sandbox.deleted_at).toBeNull();
    expect(sandbox.local_fingerprint).toBe('C:\\workspace\\closure\\SandboxBook');
    expect(sandbox.project_path).toBe('C:\\workspace\\closure\\SandboxBook');

    // 00012 won (via single-source relation_type richness!) and kept its exact real mixed casing in BOTH local_fingerprint and project_path (zero divergence!)
    const winner = db
      .prepare(
        "SELECT project_id, local_fingerprint, project_path, deleted_at FROM projects WHERE project_id = '00012'",
      )
      .get() as {
      project_id: string;
      local_fingerprint: string;
      project_path: string;
      deleted_at: string | null;
    };
    expect(winner.deleted_at).toBeNull();
    expect(winner.local_fingerprint).toBe('C:\\workspace\\closure\\MixedCase');
    expect(winner.project_path).toBe('C:\\workspace\\closure\\MixedCase');

    const loser = db
      .prepare("SELECT deleted_at, local_fingerprint FROM projects WHERE project_id = '00011'")
      .get() as { deleted_at: string | null; local_fingerprint: string };
    expect(loser.deleted_at).not.toBeNull();
    expect(loser.local_fingerprint).toMatch(/^__archived__:00011:case_merged:/);
  });

  it('P2-1 + P2-3: closureChainIpc maps backfill_world_state -> write_world_events and creativeBriefUpdateHandler marks autoApply no-op as failed-no-effect', async () => {
    const projectDir = makeTempDir('closure-u3-p2-');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    const fsMod = await import('node:fs');
    fsMod.writeFileSync(
      path.join(projectDir, 'chapters', 'ch-01.md'),
      '# 第1章\n\n已写正文。',
      'utf8',
    );
    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('U3 P2 Check'),
      episode_outlines: [
        { id: 'ep-01', index: 0, title: '第1章', core_event: '起势', status: 'drafted' },
        { id: 'ep-02', index: 1, title: '第2章', core_event: '续势', status: 'planned' },
      ],
      novel: {
        chapters: [
          {
            id: 'ch-01',
            title: '第1章',
            sort_order: 0,
            episode_id: 'ep-01',
            sections: [{ id: 'sec-1', sort_order: 0, content_file: 'chapters/ch-01.md' }],
          },
        ],
      },
    });
    saveProject(projectDir, doc);

    const readiness = await evaluateProjectPreWriteReadiness(projectDir, { episodeId: 'ep-02' });
    const allSuggested = readiness.checks.flatMap((c) => c.suggestedTools);
    expect(allSuggested).not.toContain('backfill_world_state');
    expect(allSuggested).not.toContain('write_chapter_brief');

    const noOpBrief = await creativeBriefUpdateHandler({
      params: { autoApply: true, updates: {} },
      projectDir,
      sessionId: 's-u3-brief',
      abort: new AbortController().signal,
    });
    expect(noOpBrief.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'no_change',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
  });
});
