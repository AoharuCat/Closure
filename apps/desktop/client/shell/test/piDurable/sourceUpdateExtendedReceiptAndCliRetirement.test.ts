import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchSourceUpdatePrepareInput } from '@closure/shared-contracts';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('node:os', async (original) => {
  const mod = await original<typeof import('node:os')>();
  const homedir = () => state.home || process.env.HOME || process.env.USERPROFILE || mod.homedir();
  return { ...mod, homedir, default: { ...mod, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.home || tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'owned',
        name: 'owned',
        protocol: 'openai-compatible',
        baseUrl: 'http://owned.invalid',
        apiKey: 'offline',
        models: [{ id: 'bounded', name: 'bounded', enabled: true, capability: 'text' }],
      },
    ],
  }),
}));

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { readNativeOperationUsageInTx } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { readChapterSummaryGeneration } from '../../main/db/worldStateRepository';
import { readDerivedAxisUsage } from '../../main/db/derivedAxisUsage';
import '../../main/ipc/toolHandlers/worldStateHandlers';
import { setAgentRuntimeInternal } from '../../main/ipc/agentIpc/runLeaseRegistry';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import { captureNativeSourceUpdateAction } from '../../main/runtime/piDurable/sourceUpdateActions';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { rmBestEffort } from '../rmBestEffort';
import { sqliteUsable } from '../durableStoreTestHarness';

describe('source-update extended-stage receipts & cli-observed retirement proof', () => {
  const hosts: ClosureDialogueHost[] = [];
  let allowed: string | undefined;

  afterEach(async () => {
    while (hosts.length) await hosts.pop()!.close();
    if (allowed) revokePath(allowed);
    closeDb();
    vi.restoreAllMocks();
    if (state.home) rmBestEffort(state.home);
    allowed = undefined;
    state.home = '';
  });

  it.skipIf(!sqliteUsable)(
    'completes multi-stage source-update with extended promise/arc/settings writes, preserves summary, passes readDerivedAxisUsage, and fails closed on unreceipted edits',
    async () => {
      state.home = mkdtempSync(path.join(tmpdir(), 'su-extended-receipt-'));
      const root = path.join(state.home, 'work');
      mkdirSync(path.join(root, 'chapters'), { recursive: true });
      mkdirSync(path.join(root, 'settings'), { recursive: true });
      allowPath(root);
      allowed = root;

      const doc = createEmptyProjectDocument('Extended Receipt Book');
      doc.novel = {
        chapters: [
          {
            id: 'chapter-1',
            title: 'Chapter 1',
            sort_order: 0,
            status: 'draft',
            sections: [{ id: 'sec-1', sort_order: 0, content_file: 'chapters/chapter-1.md' }],
          },
        ],
        story_decisions: [],
      };
      Object.assign(doc, { episode_outlines: [{ id: 'episode-1', title: 'Ep 1', index: 0 }] });
      writeFileSync(path.join(root, 'chapters/chapter-1.md'), 'Original saved prose.', 'utf8');
      saveProject(root, doc);
      const project = ensureProject({
        name: doc.meta.name,
        type: 'novel',
        localFingerprint: path.resolve(root),
        path: path.resolve(root),
      });

      const reExtractCalls: Array<{ chapterId: string; skipWorldExtraction?: boolean }> = [];
      setAgentRuntimeInternal({
        createSession: () => ({ id: 'stub-reextract-1', projectPath: root }),
        deleteSession: () => ({ deleted: ['stub-reextract-1'] }),
        reExtractChapter: async (
          _sid: string,
          opts: { chapterId: string; skipWorldExtraction?: boolean },
        ) => {
          reExtractCalls.push({
            chapterId: opts.chapterId,
            skipWorldExtraction: opts.skipWorldExtraction,
          });
          // Simulate legitimate extended-stage writes to promise_registry, arc_registry, and settings/*.md
          const loaded = loadProject(root)!;
          loaded.meta = { ...loaded.meta, version: (loaded.meta.version ?? 1) + 1 };
          Object.assign(loaded, {
            promise_registry: {
              promises: [
                {
                  id: 'prom-1',
                  title: 'Hidden Oath',
                  summary: 'Planted in chapter 1',
                  status: 'open',
                },
              ],
            },
            arc_registry: {
              version: 1,
              updatedBy: 'agent',
              beats: [
                {
                  id: 'beat-1',
                  episodeId: 'episode-1',
                  episodeIndex: 0,
                  arcRef: 'arc-main',
                  arcKind: 'line',
                  action: 'advance',
                  note: 'Main plot advances.',
                },
              ],
            },
          });
          saveProject(root, loaded);
          writeFileSync(
            path.join(root, 'settings', 'sync-extended.md'),
            '---\nid: sync-extended\ntitle: Synced Note\n---\nExtended stage note.\n',
            'utf8',
          );
          return { ok: true, chapterId: opts.chapterId, episodeId: 'episode-1' };
        },
      } as never);

      const gateway = createGatewayModels({
        gatewayDispatch: async () => ({
          model: 'bounded',
          text: JSON.stringify({ storyTime: 0, title: 'World', patches: [], subjects: [] }),
          finishReason: 'stop' as const,
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        }),
      });
      gateway.setModelHardLimits('owned', 'bounded', {
        version: 1,
        provenance: 'su-extended-test',
        contextWindow: 100000,
        maxOutputTokens: 4096,
      });
      const host = await openClosureDialogueHost({ projectPath: root, gateway });
      hosts.push(host);

      const input: WorkbenchSourceUpdatePrepareInput = {
        projectPath: root,
        actionId: 'extended-multi-stage-1',
        chapterIds: ['chapter-1'],
        stages: ['world', 'summary', 'promise', 'arc', 'story-sync'],
      };
      await captureNativeSourceUpdateAction(input, () =>
        captureNativeOperation(
          {
            projectPath: root,
            runPlan: { planId: 'plan-ext' },
            roles: {
              'source-update-world': {
                slot: 'extraction',
                permissionMode: 'readonly',
                toolCandidates: [],
                maxRounds: 1,
                generation: { responseMode: 'json' },
              },
            },
          },
          () => ({ ceilingTokens: 1_000_000 }),
        ),
      );
      const prepared = await host.ports.prepareNativeSourceUpdate!(input);
      const started = await host.ports.startNativeSourceUpdate!({
        operation: prepared.operation,
        expectedPacketHash: prepared.packetHash,
      });

      expect(started.reason).toBeUndefined();
      expect(started.state).toBe('completed');
      expect(reExtractCalls).toEqual([{ chapterId: 'chapter-1', skipWorldExtraction: true }]);
      // Stage 2 summary preserved & extended writes persisted
      expect(readChapterSummaryGeneration(project.projectId, 'episode-1')).toBeDefined();
      expect(readFileSync(path.join(root, 'settings', 'sync-extended.md'), 'utf8')).toContain(
        'Extended stage note.',
      );

      // Post-run readDerivedAxisUsage succeeds with zero proof rejection or source drift
      const readInput = {
        projectId: project.projectId,
        operation: prepared.operation,
        chapterId: 'chapter-1',
      };
      const axisUsage = await readDerivedAxisUsage(readInput, host.ports);
      expect(axisUsage.gaps).toEqual([]);
      expect(axisUsage.coverage).toBe('qualified');
      expect(axisUsage.gaps).not.toContain('native-completed-axis-proof-rejected');
      expect(axisUsage.gaps).not.toContain('source-not-current');
      expect(
        axisUsage.rows.every((r) => r.qualification === 'current' && r.accounting === 'settled'),
      ).toBe(true);

      // Unreceipted external edit to project.yaml MUST fail closed
      const savedYaml = readFileSync(path.join(root, 'project.yaml'), 'utf8');
      writeFileSync(path.join(root, 'project.yaml'), `${savedYaml}\n# external-tamper\n`, 'utf8');
      const afterProjectTamper = await readDerivedAxisUsage(readInput, host.ports);
      expect(afterProjectTamper.coverage).toBe('incomplete');
      expect(afterProjectTamper.gaps).toContain('source-not-current');
      expect(afterProjectTamper.gaps).toContain('native-completed-axis-proof-rejected');

      // Restore project.yaml, tamper chapters/chapter-1.md -> MUST fail closed
      writeFileSync(path.join(root, 'project.yaml'), savedYaml, 'utf8');
      writeFileSync(path.join(root, 'chapters/chapter-1.md'), 'Tampered chapter prose.', 'utf8');
      const afterChapterTamper = await readDerivedAxisUsage(readInput, host.ports);
      expect(afterChapterTamper.coverage).toBe('incomplete');
      expect(afterChapterTamper.gaps).toContain('source-not-current');
      expect(afterChapterTamper.gaps).toContain('native-completed-axis-proof-rejected');
    },
  );

  it.skipIf(!sqliteUsable)(
    'readNativeOperationUsageInTx projects cliObservedRetired: true ONLY when cliProviderCompletion & cliNativeCompletion proofs exist',
    async () => {
      const adapter = BetterSqliteAdapter.open(':memory:');
      try {
        adapter.transactionSync((tx) => {
          applyClosurePiHostSchema(tx, 1000);
          const budgetBlock = {
            version: 1,
            budgetRef: 'budget-cli-1',
            planId: 'plan-cli',
            ceilingTokens: 100000,
            policy: { mode: 'cli-observed', softLimitTokens: 50000, maxAttempts: 5 },
          };
          const baseHold = {
            version: 1,
            unit: 'total-tokens',
            budgetRef: 'budget-cli-1',
            ceilingTokens: 100000,
            reservedTokens: 1000,
            bound: {
              source: 'cli-observed',
              mode: 'cli-observed',
              deadlineMs: 60000,
              maxVisibleRounds: 5,
              reservationTokens: 1000,
            },
          };
          tx.runSync(
            `INSERT INTO closure_pi_attempts
              (attempt_id, conversation_id, task_id, phase, model_provider, model_id, carrier_attempt, status, admitted_at_ms, settled_at_ms, denial_reason, usage_json, outcome_json)
             VALUES (?, '10', '1', 'generation', 'codex-cli', 'gpt-5', 1, 'unknown', 1000, 1000, NULL, ?, ?)`,
            'att-retired',
            JSON.stringify({ input: 80, output: 40, totalTokens: 120 }),
            JSON.stringify({
              runBudget: { ...baseHold, observedTokens: 120 },
              cliProviderCompletion: { ok: true },
              cliNativeCompletion: { entryId: '1' },
            }),
          );
          tx.runSync(
            `INSERT INTO closure_pi_attempts
              (attempt_id, conversation_id, task_id, phase, model_provider, model_id, carrier_attempt, status, admitted_at_ms, settled_at_ms, denial_reason, usage_json, outcome_json)
             VALUES (?, '10', '2', 'generation', 'codex-cli', 'gpt-5', 1, 'unknown', 1000, 1000, NULL, ?, ?)`,
            'att-crashed',
            JSON.stringify({ input: 0, output: 0, totalTokens: 0 }),
            JSON.stringify({
              runBudget: { ...baseHold, observedTokens: 0 },
            }),
          );
          const usage = readNativeOperationUsageInTx(tx, {
            operations: [{ projectPath: '/book', sessionId: 's1', originalRequestId: 'r1' }],
            domains: new Map([['budget-cli-1', budgetBlock as never]]),
            qualify: (row) => ({
              callKey: row.attempt_id,
              modelRef: { keyId: row.model_provider, modelId: row.model_id },
            }),
            classifyAmbiguous: () => undefined,
          });
          const retired = usage.byCallKey.find((g) => g.callKey === 'att-retired')?.attempts[0];
          const crashed = usage.byCallKey.find((g) => g.callKey === 'att-crashed')?.attempts[0];
          expect(retired).toMatchObject({
            budgetMode: 'cli-observed',
            cliObservedRetired: true,
            observedTokens: 120,
          });
          expect(crashed?.budgetMode).toBe('cli-observed');
          expect(crashed?.cliObservedRetired).toBeUndefined();
        });
      } finally {
        await adapter.close();
      }
    },
  );
});
