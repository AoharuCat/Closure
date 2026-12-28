import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { defaultDurableStoreClock } from '@closure/shell-core/core/storeRuntimeCore';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  bootstrapGatewayHostSchema,
  isDeterministicPreDispatchNoEffectFailure,
  reconcileStaleBlockedUnknownClaims,
  type PiDurableGatewayHandle,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayReconcile';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import { publishWorldGeneration, upsertWorldSubject } from '../../main/db/worldStateRepository';
import {
  assertNativeChapterSourceReceiptsCurrent,
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocumentWithSha,
  readNativeChapterWorldSource,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { captureNativeSettingSources } from '@closure/storage-engine/db/settingMdConsumedSources';
import {
  isAuthorizedInternalReExtractWrite,
  runWithActiveSourceUpdateExtendedScope,
  runWithActiveSyncChapterStateMutationScope,
  runWithActiveSyncChapterStateParent,
  runWithLiveDispatchingConversationScope,
} from '../../main/runtime/piDurable/syncChapterStateParentScope';
import { collectPriorDraftedChapters } from '../../main/ipc/closurePrewriteMetaHelper';
import { mapNativeEnhancedIpcErrorCode } from '../../main/ipc/enhancedGenerationRuntimeIpc';
import { sqliteUsable } from '../durableStoreTestHarness';

describe('Fix Wave #10 backend runtime invariants', () => {
  let root: string;
  let homeDir: string;
  let projectDir: string;
  let otherProjectDir: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'closure-wave10-backend-'));
    homeDir = path.join(root, 'home');
    projectDir = path.join(root, 'book-a');
    otherProjectDir = path.join(root, 'book-b');
    mkdirSync(homeDir, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    mkdirSync(otherProjectDir, { recursive: true });
    allowPath(projectDir);
    allowPath(otherProjectDir);
  });

  afterEach(() => {
    closeDb();
    resetSqliteVecState();
    vi.restoreAllMocks();
    revokePath(projectDir);
    revokePath(otherProjectDir);
    rmSync(root, { recursive: true, force: true });
  });

  it('BUG-P0-12a classifies all workbench pre-dispatch refusals as failed-no-effect and auto-releases blocked-unknown claims on reconcile', () => {
    const codes = [
      'workbench-effect-native-operation-required',
      'workbench-summary-current-chain-required',
      'workbench-summary-original-required',
      'workbench-effect-manual-original-required',
      'workbench-ledger-original-changed',
      'workbench-summary-body-receipt-required',
    ];
    for (const code of codes) {
      expect(isDeterministicPreDispatchNoEffectFailure(code)).toBe(true);
      expect(isDeterministicPreDispatchNoEffectFailure(`Error: ${code}: detail`)).toBe(true);
      expect(
        isDeterministicPreDispatchNoEffectFailure(`structured-content-reports-failure: ${code}`),
      ).toBe(false);
    }
    if (!sqliteUsable) return;
    const db = new Database(':memory:');
    try {
      bootstrapGatewayHostSchema(db);
      const handle: PiDurableGatewayHandle = {
        db,
        projectId: 'proj-wave10',
        canonicalProjectRoot: projectDir,
        clock: defaultDurableStoreClock,
        dbPath: ':memory:',
        close: () => {
          if (db.open) db.close();
        },
      };
      const now = Date.now();
      db.prepare(
        `INSERT INTO closure_pi_gateway_invocations
          (invocation_id, occurrence_key, tool_id, origin, session_id, args_hash, effects_json, replay, state, effect_state, owner_instance_id, outcome_detail, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 'model', 'sess-1', 'hash', '["write"]', 'non-idempotent', 'unknown', 'unknown', 'owner-1', ?, ?, ?)`,
      ).run(
        'inv-2c8272a9',
        'occ-2c8272a9',
        'promise_ledger_update',
        'workbench-effect-native-operation-required',
        now,
        now,
      );
      db.prepare(
        `INSERT INTO closure_pi_gateway_claims
          (resource_id, holder_invocation_id, state, owner_instance_id, detail, created_at_ms, updated_at_ms)
         VALUES ('res-promise', 'inv-2c8272a9', 'blocked-unknown', 'owner-1', 'workbench-effect-native-operation-required', ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO closure_pi_gateway_invocations
          (invocation_id, occurrence_key, tool_id, origin, session_id, args_hash, effects_json, replay, state, effect_state, owner_instance_id, outcome_detail, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 'model', 'sess-1', 'hash', '["write"]', 'non-idempotent', 'unknown', 'unknown', 'owner-1', ?, ?, ?)`,
      ).run(
        'inv-real-unknown',
        'occ-real-unknown',
        'write_file',
        'io-timeout-after-write',
        now,
        now,
      );
      db.prepare(
        `INSERT INTO closure_pi_gateway_claims
          (resource_id, holder_invocation_id, state, owner_instance_id, detail, created_at_ms, updated_at_ms)
         VALUES ('res-real', 'inv-real-unknown', 'blocked-unknown', 'owner-1', 'io-timeout-after-write', ?, ?)`,
      ).run(now, now);

      const res = reconcileStaleBlockedUnknownClaims(handle, {
        currentOwnerInstanceId: 'owner-1',
        includeDeadPreviousProcessOwners: false,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.released).toHaveLength(1);
      expect(res.value.released[0]).toMatchObject({
        resourceId: 'res-promise',
        holderEffectId: 'inv-2c8272a9',
        reason: 'deterministic-pre-dispatch-no-effect',
      });
      const healedInv = db
        .prepare(
          'SELECT state, effect_state FROM closure_pi_gateway_invocations WHERE invocation_id=?',
        )
        .get('inv-2c8272a9') as { state: string; effect_state: string };
      expect(healedInv).toEqual({ state: 'failed', effect_state: 'failed-no-effect' });
      const retainedClaim = db
        .prepare('SELECT state FROM closure_pi_gateway_claims WHERE resource_id=?')
        .get('res-real') as { state: string };
      expect(retainedClaim.state).toBe('blocked-unknown');
    } finally {
      db.close();
    }
  });

  it('BUG-P0-12b allows the 4 reExtractChapter write tools ONLY inside verified active parent/source-update scopes with matching canonical projectPath', () => {
    const allowed = [
      'relationship_graph_apply',
      'promise_ledger_update',
      'arc_ledger_update',
      'materialize_chapter_summary',
    ];
    for (const toolId of allowed) {
      expect(isAuthorizedInternalReExtractWrite(toolId, projectDir)).toBe(false);
    }
    const op = { projectPath: projectDir, sessionId: 'sess-1', originalRequestId: 'req-1' };
    runWithActiveSyncChapterStateParent({ operation: op, occurrenceKey: 'occ-1:leaf' }, () => {
      for (const toolId of allowed) {
        expect(isAuthorizedInternalReExtractWrite(toolId, projectDir)).toBe(true);
        expect(isAuthorizedInternalReExtractWrite(toolId, otherProjectDir)).toBe(false);
      }
      expect(isAuthorizedInternalReExtractWrite('write_file', projectDir)).toBe(false);
      expect(isAuthorizedInternalReExtractWrite('chapter_write', projectDir)).toBe(false);
    });
    runWithActiveSourceUpdateExtendedScope(
      { projectPath: projectDir, operationId: 'op-su-1', source: 'source-update-extended' },
      () => {
        for (const toolId of allowed) {
          expect(isAuthorizedInternalReExtractWrite(toolId, projectDir)).toBe(true);
          expect(isAuthorizedInternalReExtractWrite(toolId, otherProjectDir)).toBe(false);
        }
        expect(isAuthorizedInternalReExtractWrite('write_world_events', projectDir)).toBe(false);
      },
    );
    for (const toolId of allowed) {
      expect(isAuthorizedInternalReExtractWrite(toolId, projectDir)).toBe(false);
    }
  });

  it.skipIf(!sqliteUsable)(
    'BUG-P0-11 defers mid-flight sync_chapter_state world/setting/project projection drift ONLY for own live ACP ingress-in-flight conversation, failing closed everywhere else',
    async () => {
      const doc = createEmptyProjectDocument('Sync MidFlight Book');
      doc.novel = {
        chapters: [
          {
            id: 'ch-1',
            title: 'Ch1',
            sort_order: 0,
            status: 'draft',
            sections: [{ id: 'sec-1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          },
        ],
        story_decisions: [],
      };
      writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), 'Original chapter body.', 'utf8');
      writeFileSync(path.join(projectDir, 'settings', 'world.md'), '# World\nInitial.', 'utf8');
      saveProject(projectDir, doc);
      ensureProject({
        name: 'Sync MidFlight Book',
        type: 'novel',
        path: path.resolve(projectDir),
        localFingerprint: path.resolve(projectDir),
      });
      const projectId = getProject(path.resolve(projectDir))!.projectId;
      const initialDoc = readNativeChapterProjectDocumentWithSha(projectDir);
      const ch1Sha = createHash('sha256').update('Original chapter body.', 'utf8').digest('hex');
      const validator = await createNativeChapterSourceValidator({
        projectPath: projectDir,
        basis: {
          version: 1,
          project: initialDoc.doc,
          document: initialDoc.source,
          style: { state: 'absent' },
          settings: captureNativeSettingSources(projectDir),
          world: {
            state: 'present',
            projectId,
            valueSha256: readNativeChapterWorldSource(projectId).valueSha256,
          },
          priorChapters: [{ chapterId: 'ch-1', relativePath: 'chapters/ch-1.md', sha256: ch1Sha }],
        },
        readReceipts: async () => [],
      });

      await runWithActiveSyncChapterStateMutationScope(
        { conversationId: 'conv-own', projectPath: projectDir },
        async () => {
          upsertWorldSubject(projectId, {
            id: 'char-mid',
            type: 'character',
            sourceCardId: 'card-mid',
            firstSeenStoryTime: 1,
          });
          writeFileSync(path.join(projectDir, 'settings', 'world.md'), '# World\nUpdated.', 'utf8');
          const nextDoc = loadProject(projectDir)!;
          nextDoc.meta = { ...nextDoc.meta, version: (nextDoc.meta.version ?? 1) + 1 };
          saveProject(projectDir, nextDoc);

          // Own live conversation during ACP ingress-in-flight passes
          expect(() =>
            runWithLiveDispatchingConversationScope('conv-own', () =>
              assertNativeChapterSourceReceiptsCurrent(projectDir, validator.sourceRevisions, []),
            ),
          ).not.toThrow();

          // Foreign conversation MUST fail closed
          expect(() =>
            runWithLiveDispatchingConversationScope('conv-foreign', () =>
              assertNativeChapterSourceReceiptsCurrent(projectDir, validator.sourceRevisions, []),
            ),
          ).toThrow('native-source-project-document-drift');

          // Outside ingress-in-flight (pre-dispatch / final-release) MUST fail closed
          expect(() =>
            assertNativeChapterSourceReceiptsCurrent(projectDir, validator.sourceRevisions, []),
          ).toThrow('native-source-project-document-drift');

          // Prior chapter body drift STILL fails closed even during own live sync_chapter_state
          writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), 'Tampered body!', 'utf8');
          expect(() =>
            runWithLiveDispatchingConversationScope('conv-own', () =>
              assertNativeChapterSourceReceiptsCurrent(projectDir, validator.sourceRevisions, []),
            ),
          ).toThrow('native-chapter-source-prior-chapter-drift');
          writeFileSync(
            path.join(projectDir, 'chapters', 'ch-1.md'),
            'Original chapter body.',
            'utf8',
          );
        },
      );

      // After sync_chapter_state exits mutation scope, even own live scope fails closed without receipt
      expect(() =>
        runWithLiveDispatchingConversationScope('conv-own', () =>
          assertNativeChapterSourceReceiptsCurrent(projectDir, validator.sourceRevisions, []),
        ),
      ).toThrow('native-source-project-document-drift');
    },
  );

  it.skipIf(!sqliteUsable)(
    'BUG-P0-13 computes hasFreshWorldExtraction independently from missing closure_chapter_summary',
    async () => {
      const prose = '---\norder: 0\n---\nPublished chapter prose.';
      const bodySha = createHash('sha256').update('Published chapter prose.', 'utf8').digest('hex');
      writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), prose, 'utf8');
      const doc = createEmptyProjectDocument('World Freshness Book');
      saveProject(projectDir, doc);
      ensureProject({
        name: 'World Freshness Book',
        type: 'novel',
        path: path.resolve(projectDir),
        localFingerprint: path.resolve(projectDir),
      });
      const projectId = getProject(path.resolve(projectDir))!.projectId;
      const rawChapters = [
        { id: 'ch-1', sort_order: 0, sections: [{ content_file: 'chapters/ch-1.md' }] },
      ];
      const rawEpisodes = [{ id: 'ep-1', index: 0, title: 'Ep 1' }];

      // Before publication: both summary and world extraction are false
      const before = await collectPriorDraftedChapters({
        projectPath: projectDir,
        projectId,
        rawChapters,
        rawEpisodes,
        summaryByEpisode: new Map(),
      });
      expect(before[0]).toMatchObject({
        hasProse: true,
        hasFreshSummary: false,
        hasFreshWorldExtraction: false,
      });

      // Publish fresh world generation with NO chapter summary row
      publishWorldGeneration(
        projectId,
        'ep-1',
        [],
        {
          physical: { outcome: 'succeeded', patchCount: 0 },
          cognitive: { outcome: 'succeeded', patchCount: 0 },
          emotional: { outcome: 'succeeded', patchCount: 0 },
          relational: { outcome: 'succeeded', patchCount: 0 },
          factional: { outcome: 'succeeded', patchCount: 0 },
        },
        { basis: { draftSha256: bodySha } },
      );
      const afterPublish = await collectPriorDraftedChapters({
        projectPath: projectDir,
        projectId,
        rawChapters,
        rawEpisodes,
        summaryByEpisode: new Map(),
      });
      expect(afterPublish[0]).toMatchObject({
        hasProse: true,
        hasFreshSummary: false,
        hasFreshWorldExtraction: true,
      });

      // Modify chapter body -> world extraction becomes stale (false)
      writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), 'Changed body.', 'utf8');
      const afterEdit = await collectPriorDraftedChapters({
        projectPath: projectDir,
        projectId,
        rawChapters,
        rawEpisodes,
        summaryByEpisode: new Map(),
      });
      expect(afterEdit[0]?.hasFreshWorldExtraction).toBe(false);
    },
  );

  it('BUG-P1-11a maps source-drift errors to enhanced-generation:source-drifted', () => {
    const drifted = [
      'native-source-update-source-drift',
      'native-source-update-chapter-drift',
      'native-source-update-project-drift',
      'native-source-update-setting-source-drift',
      'native-source-update-world-drift',
      'native-source-update-source-qualification-changed',
      'source-qualification-changed',
      'material-bytes-changed',
      'material-stale',
      'native-enhanced-material-bytes-changed',
    ];
    for (const msg of drifted) {
      expect(mapNativeEnhancedIpcErrorCode(new Error(msg))).toBe(
        'enhanced-generation:source-drifted',
      );
    }
    expect(mapNativeEnhancedIpcErrorCode(new Error('unmapped-random-error'))).toBe(
      'enhanced-generation:operation-failed',
    );
  });
});
