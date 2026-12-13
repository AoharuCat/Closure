import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Json,
  PiAuthorityBinding,
  PiNativeToolSpec,
  TextGenerationResponse,
} from '@closure/shared-contracts';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
  encrypt: () => {
    throw new Error('no credentials');
  },
  decrypt: () => {
    throw new Error('no credentials');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveSummaryModel: () => null,
  resolveModel: (ref: { keyId: string; modelId: string }) => ({
    ...ref,
    protocol: 'openai-compatible',
  }),
  handleGenerateText: async () => {
    throw new Error('no provider');
  },
  handleGenerateTextStream: async () => {
    throw new Error('no provider');
  },
}));
vi.mock('../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: () => undefined }));

import { canonicalJsonHash } from '../main/runtime/storeRuntimeCore';
import {
  EXTERNAL_AUTHORITY_COMPACT_THRESHOLD_BYTES,
  captureCompactExternalAuthoritySnapshot,
  captureExternalAuthoritySnapshot,
  compactExternalAuthoritySnapshot,
  externalAuthorityMatches,
  externalAuthorityRowMatches,
  externalAuthoritySnapshotSchema,
} from '../main/runtime/piDurable/externalAuthoritySnapshot';
import {
  CLOSURE_PI_HOST_SCHEMA_VERSION,
  applyClosurePiHostSchema,
} from '../main/runtime/piDurable/hostSchema';
import { BetterSqliteAdapter } from '../main/runtime/piDurable/sqliteAdapter';
import { openClosurePiStorage } from '../main/runtime/piDurable/storage';
import {
  clearPiBlobMemoryCache,
  compactHistoricalAttemptSnapshots,
  compactTurnControlsPayload,
  putPiBlobsQueued,
  readTurnControls,
  resolveTurnControlsToolManifest,
} from '../main/runtime/piDurable/piBlobStore';
import {
  clearNativeOperationSnapshotParseCache,
  parseNativeOperationSnapshot,
  serializeNativeOperationSnapshotWithBlobs,
  type NativeConfiguredRole,
  type NativeOperationSnapshot,
} from '../main/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../main/runtime/piDurable/modelsGateway';
import { captureNativeAuthorOperation } from '../main/runtime/piDurable/nativeOperation';

const tempDirs: string[] = [];
const openAdapters: BetterSqliteAdapter[] = [];
const openHosts: ClosureDialogueHost[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLargeToolSpecs(count: number, schemaPadBytes = 3200): PiNativeToolSpec[] {
  const specs: PiNativeToolSpec[] = [];
  for (let i = 0; i < count; i++) {
    const id =
      i === 0
        ? 'write_chapter'
        : i === 1
          ? 'recall_story'
          : `tool_spec_${String(i).padStart(3, '0')}`;
    specs.push({
      id,
      description: `Detailed tool ${id} description for Wave 12 CAS deduplication test`,
      parametersJson: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: 'x'.repeat(schemaPadBytes) },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
        required: ['query'],
      },
      manifestRevision: `rev-${i}`,
    });
  }
  return specs;
}

function makeAuthorityBinding(
  projectPath: string,
  revisions: Record<string, string>,
): PiAuthorityBinding {
  return {
    scope: 'conversation',
    scopeId: '393',
    actor: 'author-main',
    projectPath,
    inputRevision: 7,
    cancelGeneration: 0,
    basisEpoch: 4,
    permissions: ['execution'],
    role: 'dialogue-root',
    model: { provider: 'openai', modelId: 'gpt-test' },
    revisions,
    ownerScope: {
      kind: 'project',
      projectPath,
      workId: 'work-wave12',
      registryId: '90001',
    },
  };
}

function makeAuthorityRow(binding: PiAuthorityBinding) {
  return {
    scope: binding.scope,
    scope_id: binding.scopeId,
    actor: binding.actor,
    project_path: binding.projectPath,
    input_revision: binding.inputRevision,
    cancel_generation: binding.cancelGeneration,
    basis_epoch: binding.basisEpoch,
    cancelled: 0,
    permissions_json: JSON.stringify(binding.permissions),
    policy_ceiling: binding.policyCeiling ?? null,
    role: binding.role ?? null,
    model_json: binding.model ? JSON.stringify(binding.model) : null,
    media_json: binding.media ? JSON.stringify(binding.media) : null,
    revisions_json: JSON.stringify(binding.revisions),
    owner_scope_json: binding.ownerScope ? JSON.stringify(binding.ownerScope) : null,
  };
}

afterEach(async () => {
  while (openHosts.length > 0) {
    await openHosts.pop()!.close();
  }
  while (openAdapters.length > 0) {
    await openAdapters
      .pop()!
      .close()
      .catch(() => undefined);
  }
  clearPiBlobMemoryCache();
  clearNativeOperationSnapshotParseCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup on Windows
    }
  }
});

describe('Wave 12 pi-durable.sqlite P0+P1 lossless slimming', () => {
  it('P0: captures compact v2 snapshot with revisionsSha256 for large revisions while keeping 100% v1/v2 cryptographic equivalence', () => {
    const projectPath = 'C:\\projects\\wave12-p0';
    const largeRevisions = {
      'closure.operation': JSON.stringify({ roles: { root: 'A'.repeat(250_000) } }),
      'closure.turn-controls': JSON.stringify({
        originRequestId: 'req-1',
        pad: 'B'.repeat(120_000),
      }),
    };
    const binding = makeAuthorityBinding(projectPath, largeRevisions);
    const row = makeAuthorityRow(binding);

    // Large revisions automatically emit compact v2 (< 1 KB instead of ~370 KB).
    const v2 = captureExternalAuthoritySnapshot(binding);
    expect(v2.version).toBe(2);
    if (v2.version !== 2) throw new Error('expected v2');
    expect(v2.revisionsSha256).toBe(canonicalJsonHash(largeRevisions as Json));
    expect(JSON.stringify(v2).length).toBeLessThan(1024);
    expect(v2).not.toHaveProperty('revisions');

    // Cross-version equivalence: both v2 and legacy v1 snapshots match binding & DB row.
    const legacyV1 = {
      version: 1 as const,
      scope: binding.scope,
      scopeId: binding.scopeId,
      actor: binding.actor,
      projectPath: binding.projectPath!,
      inputRevision: binding.inputRevision,
      cancelGeneration: binding.cancelGeneration,
      basisEpoch: binding.basisEpoch,
      permissions: binding.permissions,
      role: binding.role,
      model: binding.model,
      revisions: largeRevisions,
      ownerScope: binding.ownerScope,
    };
    expect(externalAuthorityMatches(v2, binding)).toBe(true);
    expect(externalAuthorityRowMatches(v2, row)).toBe(true);
    expect(externalAuthorityMatches(legacyV1, binding)).toBe(true);
    expect(externalAuthorityRowMatches(legacyV1, row)).toBe(true);

    // Any 1-bit drift in revisions or scalar fields fails immediately.
    const driftedBinding = makeAuthorityBinding(projectPath, {
      ...largeRevisions,
      'closure.turn-controls': `${largeRevisions['closure.turn-controls']} `,
    });
    expect(externalAuthorityMatches(v2, driftedBinding)).toBe(false);
    expect(externalAuthorityRowMatches(v2, makeAuthorityRow(driftedBinding))).toBe(false);
    expect(externalAuthorityMatches({ ...v2, revisionsSha256: '0'.repeat(64) }, binding)).toBe(
      false,
    );
    expect(externalAuthorityMatches({ ...v2, scopeId: 'foreign' }, binding)).toBe(false);
    expect(externalAuthorityMatches({ ...v2, basisEpoch: 99 }, binding)).toBe(false);

    // Small/empty revisions remain v1 (guarding ownerScopeBinding & nativeCliTelemetryCompletion fault tests).
    const smallBinding = makeAuthorityBinding(projectPath, { 'closure.assignment': 'a1' });
    expect(JSON.stringify(smallBinding.revisions).length).toBeLessThanOrEqual(
      EXTERNAL_AUTHORITY_COMPACT_THRESHOLD_BYTES,
    );
    const v1Small = captureExternalAuthoritySnapshot(smallBinding);
    expect(v1Small.version).toBe(1);
    expect(externalAuthorityMatches(v1Small, smallBinding)).toBe(true);
    // Mutating v1 snapshot's version to 2 (nativeCliTelemetryCompletion corrupt-authority test) MUST fail strict schema.
    expect(externalAuthoritySnapshotSchema.safeParse({ ...v1Small, version: 2 }).success).toBe(
      false,
    );
    expect(externalAuthorityMatches({ ...v1Small, version: 2 }, smallBinding)).toBe(false);

    // compactExternalAuthoritySnapshot converts v1 -> v2 and is idempotent on v2.
    const compactedFromV1 = compactExternalAuthoritySnapshot(legacyV1);
    expect(compactedFromV1).toEqual(v2);
    expect(compactExternalAuthoritySnapshot(v2)).toEqual(v2);
    expect(captureCompactExternalAuthoritySnapshot(smallBinding).version).toBe(2);
  });

  it('P1 DDL: fresh pi-durable.sqlite sets host schema v19, creates closure_pi_blobs, and enables PRAGMA auto_vacuum = INCREMENTAL', async () => {
    const dir = makeTempDir('w12-ddl-');
    const dbPath = path.join(dir, 'pi-durable.sqlite');
    const adapter = BetterSqliteAdapter.open(dbPath);
    openAdapters.push(adapter);
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
    await adapter.close();
    openAdapters.pop();

    const raw = new Database(dbPath, { readonly: true });
    try {
      expect(raw.pragma('auto_vacuum', { simple: true })).toBe(2);
      expect(
        raw.prepare('SELECT version FROM closure_pi_host_schema WHERE singleton = 1').get(),
      ).toEqual({
        version: CLOSURE_PI_HOST_SCHEMA_VERSION,
      });
      const table = raw
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_blobs'")
        .get();
      expect(table).toEqual({ name: 'closure_pi_blobs' });
    } finally {
      raw.close();
    }

    // Existing v18 DB without auto_vacuum upgrades cleanly to v19 without altering existing auto_vacuum mode.
    const legacyDir = makeTempDir('w12-v18-');
    const legacyPath = path.join(legacyDir, 'pi-durable.sqlite');
    const seed = new Database(legacyPath);
    try {
      seed.pragma('auto_vacuum = NONE');
      seed.exec('CREATE TABLE dummy (id INTEGER PRIMARY KEY)');
    } finally {
      seed.close();
    }
    const upgraded = BetterSqliteAdapter.open(legacyPath);
    openAdapters.push(upgraded);
    upgraded.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
    await upgraded.close();
    openAdapters.pop();

    const check = new Database(legacyPath, { readonly: true });
    try {
      expect(check.pragma('auto_vacuum', { simple: true })).toBe(0);
      expect(
        check.prepare('SELECT version FROM closure_pi_host_schema WHERE singleton = 1').get(),
      ).toEqual({
        version: CLOSURE_PI_HOST_SCHEMA_VERSION,
      });
      expect(
        check
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_blobs'")
          .get(),
      ).toEqual({
        name: 'closure_pi_blobs',
      });
    } finally {
      check.close();
    }
  });

  it('P1 CAS: deduplicates 38-role closure.operation (411 refs -> 128 blobs) & closure.turn-controls toolManifest with cold-reopen transparent hydration', async () => {
    const projectDir = makeTempDir('w12-cas-');
    const dbPath = path.join(projectDir, '.closure', 'runtime', 'pi-durable.sqlite');
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const adapter = BetterSqliteAdapter.open(dbPath);
    openAdapters.push(adapter);
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));

    const uniqueSpecs = makeLargeToolSpecs(128, 3200);
    const roles: Record<string, NativeConfiguredRole> = {};
    // Dialogue root carries 127 tools; 37 specialist roles share subsets totalling 411 toolCandidate entries.
    roles['dialogue-root'] = {
      modelRef: { keyId: 'k1', modelId: 'm1' },
      thinkingLevel: 'off',
      fallbacks: [],
      generation: {},
      toolCandidates: uniqueSpecs.slice(0, 127),
      permissionMode: 'execution',
      maxRounds: 40,
    };
    for (let r = 1; r < 38; r++) {
      const start = (r * 3) % 120;
      const sliceCount = r <= 12 ? 12 : 6;
      const subset: PiNativeToolSpec[] = [];
      for (let j = 0; j < sliceCount; j++) {
        subset.push(uniqueSpecs[(start + j) % uniqueSpecs.length]);
      }
      if (r === 1) subset.push(uniqueSpecs[127]);
      roles[`role-${String(r).padStart(2, '0')}`] = {
        modelRef: { keyId: 'k1', modelId: 'm1' },
        thinkingLevel: 'off',
        fallbacks: [],
        generation: {},
        toolCandidates: subset,
        permissionMode: 'readonly',
        maxRounds: 20,
      };
    }

    const snapshot: NativeOperationSnapshot = {
      version: 1,
      projectPath: projectDir,
      planId: 'plan-w12',
      ceilingTokens: 1_000_000,
      roles,
      authorPermissionMode: 'execution',
      sessionId: 'sess-w12',
      originalRequestId: 'req-w12',
      rootRole: 'dialogue-root',
      rootCallKey: 'req-w12',
      rootSource: 'dialogue',
      rootInvocationKey: 'sess-w12',
      rootAttempt: 1,
      rootKind: 'session',
    };

    const inlineBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    expect(inlineBytes).toBeGreaterThan(1_200_000);

    const packedOp = serializeNativeOperationSnapshotWithBlobs(snapshot);
    const compactOpBytes = Buffer.byteLength(packedOp.json, 'utf8');
    expect(packedOp.blobs).toHaveLength(128);
    expect(compactOpBytes).toBeLessThan(25_000);
    expect(compactOpBytes / inlineBytes).toBeLessThan(0.03);

    await putPiBlobsQueued(adapter, packedOp.blobs);

    // Compact closure.turn-controls with the same 127 tools -> 0 new rows in closure_pi_blobs!
    const rawTurnControls = JSON.stringify({
      version: 1,
      originRequestId: 'req-w12',
      modelRef: { keyId: 'k1', modelId: 'm1' },
      fallbacks: [],
      maxRounds: 40,
      budgetRef: 'run-budget:1:req-w12',
      nativeParents: [],
      thinkingLevel: 'off',
      suppliedThinkingLevel: 'off',
      generation: null,
      toolManifest: uniqueSpecs.slice(0, 127),
      permissionMode: 'execution',
    });
    const inlineControlsBytes = Buffer.byteLength(rawTurnControls, 'utf8');
    expect(inlineControlsBytes).toBeGreaterThan(400_000);

    const packedControls = compactTurnControlsPayload(rawTurnControls);
    const compactControlsBytes = Buffer.byteLength(packedControls.compactedJson, 'utf8');
    expect(compactControlsBytes).toBeLessThan(12_000);
    await putPiBlobsQueued(adapter, packedControls.blobs);

    await adapter.close();
    openAdapters.pop();

    // Verify DB has exactly 128 unique rows in closure_pi_blobs.
    const raw = new Database(dbPath, { readonly: true });
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM closure_pi_blobs').get()).toEqual({ n: 128 });
    } finally {
      raw.close();
    }

    // Cold-reopen test: wipe ALL in-memory caches and hydrate transparently from disk!
    clearPiBlobMemoryCache();
    clearNativeOperationSnapshotParseCache();

    const hydratedOp = parseNativeOperationSnapshot(packedOp.json);
    expect(hydratedOp).toEqual(snapshot);

    // Legacy v1 inline closure.operation remains 100% compatible.
    clearNativeOperationSnapshotParseCache();
    expect(parseNativeOperationSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);

    // Cold hydrate closure.turn-controls via readTurnControls & resolveTurnControlsToolManifest.
    clearPiBlobMemoryCache();
    const hydratedControls = readTurnControls<{
      toolManifest?: PiNativeToolSpec[];
      originRequestId: string;
    }>(packedControls.compactedJson, { projectPath: projectDir });
    expect(hydratedControls?.originRequestId).toBe('req-w12');
    expect(hydratedControls?.toolManifest).toEqual(uniqueSpecs.slice(0, 127));
    expect(
      resolveTurnControlsToolManifest(JSON.parse(packedControls.compactedJson), {
        projectPath: projectDir,
      }),
    ).toEqual(uniqueSpecs.slice(0, 127));
    // Legacy inline turn-controls remains 100% compatible.
    expect(
      readTurnControls<{ toolManifest?: PiNativeToolSpec[] }>(rawTurnControls)?.toolManifest,
    ).toEqual(uniqueSpecs.slice(0, 127));

    // Missing/corrupt blob fails closed.
    clearPiBlobMemoryCache();
    clearNativeOperationSnapshotParseCache();
    const missingRefOp = JSON.parse(packedOp.json) as Record<string, unknown>;
    (missingRefOp.toolSpecRefs as string[])[0] = 'f'.repeat(64);
    expect(() => parseNativeOperationSnapshot(JSON.stringify(missingRefOp))).toThrow(
      'native-operation-snapshot-corrupt',
    );
  });

  it('Historical compaction: shrinks terminal v1 attempts.outcome_json while NEVER touching active rows or closure_pi_bindings.binding_json', async () => {
    const dir = makeTempDir('w12-compact-');
    const dbPath = path.join(dir, 'pi-durable.sqlite');
    const projectPath = path.join(dir, 'proj');
    const adapter = BetterSqliteAdapter.open(dbPath);
    openAdapters.push(adapter);
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
    await adapter.close();
    openAdapters.pop();

    const hugeRevisions = {
      'closure.operation': JSON.stringify({ roles: { root: 'Z'.repeat(180_000) } }),
      'closure.turn-controls': JSON.stringify({
        originRequestId: 'req-hist',
        pad: 'Y'.repeat(80_000),
      }),
    };
    const binding = makeAuthorityBinding(projectPath, hugeRevisions);
    const authorityRow = makeAuthorityRow(binding);
    const legacyV1Snapshot = {
      version: 1 as const,
      scope: binding.scope,
      scopeId: binding.scopeId,
      actor: binding.actor,
      projectPath: binding.projectPath!,
      inputRevision: binding.inputRevision,
      cancelGeneration: binding.cancelGeneration,
      basisEpoch: binding.basisEpoch,
      permissions: binding.permissions,
      role: binding.role,
      model: binding.model,
      revisions: hugeRevisions,
      ownerScope: binding.ownerScope,
    };
    const bindingPayloadJson = JSON.stringify({
      conversationId: '393',
      requestId: 'req-hist',
      payloadHash: 'a'.repeat(64),
      authority: {
        actor: binding.actor,
        projectPath: binding.projectPath,
        inputRevision: binding.inputRevision,
        cancelGeneration: binding.cancelGeneration,
        permissions: binding.permissions,
        role: binding.role,
        model: binding.model,
        ownerScope: binding.ownerScope,
        revisions: hugeRevisions,
      },
      createdAtMs: 1_700_000_000_000,
    });
    const originalBindingHash = canonicalJsonHash(JSON.parse(bindingPayloadJson) as Json);

    const makeOutcomeJson = (tag: string) =>
      JSON.stringify({
        cliInvocation: { version: 1, originalRequestId: 'req-hist', taskId: tag },
        runBudget: { budgetRef: 'run-budget:393:req-hist', settledTokens: 42 },
        nativeInputOrigin: { version: 1, bindingHash: originalBindingHash },
        externalAuthoritySnapshot: legacyV1Snapshot,
      });

    const db = new Database(dbPath);
    try {
      db.prepare(
        `INSERT INTO closure_pi_bindings (conversation_id, request_id, payload_hash, binding_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?)`,
      ).run('393', 'req-hist', 'a'.repeat(64), bindingPayloadJson, 1_700_000_000_000);

      const insertAttempt = db.prepare(
        `INSERT INTO closure_pi_attempts
         (attempt_id, conversation_id, task_id, phase, model_provider, model_id, status, admitted_at_ms, outcome_json)
         VALUES (?, '393', ?, 'generation', 'openai', 'gpt-test', ?, 1700000000000, ?)`,
      );
      // Leading non-v1 large rows (>64KB without v1 snapshot + malformed large text) MUST NOT starve the LIMIT window.
      insertAttempt.run(
        'att-non-v1-large',
        't0',
        'settled',
        JSON.stringify({ note: 'N'.repeat(90_000), externalAuthoritySnapshot: { version: 2 } }),
      );
      insertAttempt.run('att-malformed-large', 't0b', 'settled', `{not-json:${'M'.repeat(90_000)}`);
      insertAttempt.run('att-settled', 't1', 'settled', makeOutcomeJson('t1'));
      insertAttempt.run('att-unknown', 't2', 'unknown', makeOutcomeJson('t2'));
      insertAttempt.run('att-aborted', 't3', 'aborted', makeOutcomeJson('t3'));
      insertAttempt.run('att-active', 't4', 'dispatching', makeOutcomeJson('t4'));

      // Batch 1 with maxRows=2 leaves 1 more terminal row.
      const firstPass = compactHistoricalAttemptSnapshots(db, { maxRows: 2, maxDurationMs: 5000 });
      expect(firstPass.scanned).toBe(2);
      expect(firstPass.compacted).toBe(2);
      expect(firstPass.bytesSaved).toBeGreaterThan(400_000);
      expect(firstPass.hasMore).toBe(true);

      // Batch 2 compacts the 3rd terminal row.
      const secondPass = compactHistoricalAttemptSnapshots(db, {
        maxRows: 10,
        maxDurationMs: 5000,
      });
      expect(secondPass.scanned).toBe(1);
      expect(secondPass.compacted).toBe(1);
      expect(secondPass.bytesSaved).toBeGreaterThan(200_000);
      expect(secondPass.hasMore).toBe(false);

      // Batch 3 is strictly idempotent (0 writes).
      const thirdPass = compactHistoricalAttemptSnapshots(db, { maxRows: 10, maxDurationMs: 5000 });
      expect(thirdPass).toEqual({ scanned: 0, compacted: 0, bytesSaved: 0, hasMore: false });

      // Verify terminal attempts are compact v2, preserve sibling fields, and match authority row.
      for (const id of ['att-settled', 'att-unknown', 'att-aborted']) {
        const row = db
          .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?')
          .get(id) as {
          outcome_json: string;
        };
        expect(row.outcome_json.length).toBeLessThan(2048);
        const parsed = JSON.parse(row.outcome_json);
        expect(parsed.externalAuthoritySnapshot.version).toBe(2);
        expect(parsed.externalAuthoritySnapshot.revisionsSha256).toBe(
          canonicalJsonHash(hugeRevisions as Json),
        );
        expect(externalAuthorityRowMatches(parsed.externalAuthoritySnapshot, authorityRow)).toBe(
          true,
        );
        expect(parsed.nativeInputOrigin.bindingHash).toBe(originalBindingHash);
        expect(parsed.runBudget.settledTokens).toBe(42);
      }

      // Active dispatching row MUST remain untouched.
      const activeRow = db
        .prepare("SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = 'att-active'")
        .get() as {
        outcome_json: string;
      };
      expect(JSON.parse(activeRow.outcome_json).externalAuthoritySnapshot.version).toBe(1);
      expect(activeRow.outcome_json.length).toBeGreaterThan(200_000);

      // RED LINE: closure_pi_bindings.binding_json MUST be byte-for-byte untouched!
      const savedBinding = db
        .prepare(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
        )
        .get('393', 'req-hist') as { binding_json: string };
      expect(savedBinding.binding_json).toBe(bindingPayloadJson);
      expect(canonicalJsonHash(JSON.parse(savedBinding.binding_json) as Json)).toBe(
        originalBindingHash,
      );
    } finally {
      db.close();
    }

    // Verify openClosurePiStorage automatically runs bounded historical compaction on open.
    const openDir = makeTempDir('w12-open-compact-');
    const openDbPath = path.join(openDir, 'pi-durable.sqlite');
    const initHandle = await openClosurePiStorage({
      dbPath: openDbPath,
      openMode: 'create',
      ownerId: 'owner-init',
    });
    await initHandle.storage.close(BACKGROUND_CONTEXT);
    await initHandle.adapter.close();

    const seedDb = new Database(openDbPath);
    try {
      seedDb
        .prepare(
          `INSERT INTO closure_pi_attempts
           (attempt_id, conversation_id, task_id, phase, model_provider, model_id, status, admitted_at_ms, outcome_json)
           VALUES ('att-boot', '393', 'tb', 'generation', 'openai', 'gpt-test', 'settled', 1700000000000, ?)`,
        )
        .run(makeOutcomeJson('tb'));
    } finally {
      seedDb.close();
    }

    const reopened = await openClosurePiStorage({
      dbPath: openDbPath,
      openMode: 'existing-only',
      ownerId: 'owner-init',
    });
    await reopened.storage.close(BACKGROUND_CONTEXT);
    await reopened.adapter.close();

    const verifyBoot = new Database(openDbPath, { readonly: true });
    try {
      const bootRow = verifyBoot
        .prepare("SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = 'att-boot'")
        .get() as {
        outcome_json: string;
      };
      expect(bootRow.outcome_json.length).toBeLessThan(2048);
      expect(JSON.parse(bootRow.outcome_json).externalAuthoritySnapshot.version).toBe(2);
    } finally {
      verifyBoot.close();
    }
  });

  it('End-to-end ClosureDialogueHost: 3 turns with large multi-role tool manifests deduplicate into closure_pi_blobs and stay compact per turn', async () => {
    const projectDir = makeTempDir('w12-e2e-');
    const tools = makeLargeToolSpecs(24, 4000);
    let callCount = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (): Promise<TextGenerationResponse> => {
        callCount++;
        return {
          model: 'w12-model',
          text: `Response turn ${callCount}`,
          finishReason: 'stop',
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        };
      },
    });
    gateway.setModelHardLimits('w12-provider', 'w12-model', {
      version: 1,
      provenance: 'wave12-slimming-test',
      contextWindow: 128_000,
      maxOutputTokens: 4_096,
    });
    const modelRef = { keyId: 'w12-provider', modelId: 'w12-model' };
    const host = await openClosureDialogueHost({
      projectPath: projectDir,
      gateway,
      runBudgetPlans: {
        resolve: (id) => (id === 'w12-plan' ? { ceilingTokens: 2_000_000 } : undefined),
      },
    });
    openHosts.push(host);

    const roleToolCandidates: Record<string, readonly PiNativeToolSpec[]> = {
      'writer-draft': tools.slice(0, 12),
      'writer-selfcheck': tools.slice(0, 12),
      'review-judge': tools.slice(4, 16),
      'plan-review': tools.slice(4, 16),
      'multi-review': tools.slice(8, 20),
      'route-judge': tools.slice(8, 20),
      'revision-guard': tools.slice(10, 22),
      extraction: tools.slice(12, 24),
      dispatch: tools.slice(0, 18),
      director: tools.slice(0, 18),
      'chain-mutation': tools.slice(0, 6),
    };

    for (let turn = 1; turn <= 3; turn++) {
      const capture = captureNativeAuthorOperation(
        {
          projectPath: projectDir,
          permissionMode: 'execution',
          tools,
          roleToolCandidates,
        },
        { planId: 'w12-plan' },
        () => ({ ceilingTokens: 2_000_000 }),
      );
      const outcome = await host.ports.runNativeTurn(
        {
          projectPath: projectDir,
          sessionId: 'sess-e2e',
          requestId: `req-e2e-${turn}`,
          userContent: `Turn ${turn} prompt`,
          tools,
          toolCandidates: tools,
          resolveTools: () => tools,
          modelRef,
          permissionMode: 'execution',
          maxRounds: 10,
          operationCapture: capture,
          abort: new AbortController().signal,
          onEvent: () => undefined,
        },
        async () => ({ output: 'ok' }),
      );
      expect(outcome.status).toBe('completed');
    }

    await host.close();
    openHosts.pop();

    const dbPath = path.join(projectDir, '.closure', 'runtime', 'pi-durable.sqlite');
    const db = new Database(dbPath, { readonly: true });
    try {
      // Unique tools stored ONCE across all 3 turns and all roles.
      const blobCount = db.prepare('SELECT COUNT(*) AS n FROM closure_pi_blobs').get() as {
        n: number;
      };
      expect(blobCount.n).toBe(24);

      // Every binding_json row is compact (< 20 KB instead of > 600 KB inline!).
      const bindings = db
        .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid')
        .all() as Array<{
        binding_json: string;
      }>;
      expect(bindings).toHaveLength(3);
      for (const row of bindings) {
        expect(Buffer.byteLength(row.binding_json, 'utf8')).toBeLessThan(20_000);
        const parsed = JSON.parse(row.binding_json);
        const opText = parsed.authority.revisions['closure.operation'];
        const controlsText = parsed.authority.revisions['closure.turn-controls'];
        // Cold hydrate from disk verifies zero loss of tool specs.
        clearPiBlobMemoryCache();
        clearNativeOperationSnapshotParseCache();
        const op = parseNativeOperationSnapshot(opText);
        expect(op.roles['dialogue-root'].toolCandidates).toHaveLength(24);
        expect(op.roles.director.toolCandidates).toHaveLength(18);
        const controls = readTurnControls<{ toolManifest?: PiNativeToolSpec[] }>(controlsText, {
          projectPath: projectDir,
        });
        expect(controls?.toolManifest).toHaveLength(24);
      }

      // Authority revisions_json is also compact.
      const authRow = db
        .prepare("SELECT revisions_json FROM closure_pi_authority WHERE scope='conversation'")
        .get() as {
        revisions_json: string;
      };
      expect(Buffer.byteLength(authRow.revisions_json, 'utf8')).toBeLessThan(20_000);
    } finally {
      db.close();
    }
  });
});
