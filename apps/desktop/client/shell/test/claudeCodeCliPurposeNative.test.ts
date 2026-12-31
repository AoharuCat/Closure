import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { ResolvedModel } from '@closure/shared-contracts';
import type { RunSnapshot } from '@closure/desktop-agent';
import { createReaderAuditNode } from '../../../agent/src/nodes/chapter-nodes';
const routing = vi.hoisted(() => ({ model: undefined as ResolvedModel | undefined }));
vi.mock('@closure/desktop-agent', async (original) => ({
  ...(await original<typeof import('@closure/desktop-agent')>()),
  assignmentThinkingControl: () => ({ level: 'off' }),
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.env.TEMP },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: (ref: object) => ({ ...routing.model, ...ref }),
  handleGenerateText: () => {
    throw new Error('Unexpected HTTP generation');
  },
  handleGenerateTextStream: () => {
    throw new Error('Unexpected HTTP generation');
  },
}));
import { setTaskSlotResolver } from '@closure/desktop-agent';
import {
  installDeconLlmCoreProduction,
  getDeconLlmCore,
  __clearDeconLlmCoreForTest,
} from '@closure/creative-domains/decon/deconLlmCore';
import {
  buildDeconFactsUserPrompt,
  DECON_P1B_SYSTEM_PROMPT,
  parseDeconFactsSegmentResponse,
} from '../main/decon/p1Extract';
import { splitParagraphBlocks } from '../main/ipc/toolHandlers/materialIngest';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { cleanup } from './claudeCodeCliQualificationFixture';
import {
  formatResponse,
  preparedPurposeFixture,
  purposeFacts,
} from './claudeCodeCliPurposePreparedFixture';

const suite = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1' ? describe : describe.skip;
suite('canonical p1b purpose through real prepared SDK and native producer SQLite', () => {
  it.each(['complete', 'repair', 'empty', 'third'] as const)(
    'preserves the actual decon producer contract and original ledger: %s',
    async (kind) => {
      const derived = 'Ada opens an owned brass watch and records a witnessed choice.';
      const value = {
        ...purposeFacts,
        events: [
          {
            what: 'Ada opens the watch.',
            paraRange: { start: 0, end: 1 },
            quote: derived,
            kernel: true,
          },
        ],
      };
      const invalid = formatResponse({}, 'empty-1');
      const plan =
        kind === 'complete'
          ? [formatResponse(value)]
          : kind === 'repair'
            ? [invalid, formatResponse(value)]
            : [
                invalid,
                formatResponse({}, 'empty-2'),
                ...(kind === 'third' ? [formatResponse(value, 'third-response')] : []),
              ];
      const f = await preparedPurposeFixture(plan);
      allowPath(f.root);
      _setModelConfigDirForTest(join(f.root, 'owned-config'));
      routing.model = {
        protocol: 'claude-code-cli',
        keyId: 'owned-p1b',
        modelId: 'haiku',
        cliExecutable: f.executable,
        cliConfigRef: f.settings,
        configuredMaxOutputTokens: 8192,
        capability: 'text',
        baseUrl: f.remote.url,
        apiKey: 'owned-loopback-only',
      };
      setTaskSlotResolver(() => ({ keyId: 'owned-p1b', modelId: 'haiku' }));
      const unregister = registerCliProviderAdapter(f.adapter);
      const host = await openClosureDialogueHost({
        projectPath: f.root,
        resolveExternalModel: (ref) => ({ ...routing.model, ...ref }) as ResolvedModel,
        resolveExternalTurnMode: () => 'text-only',
        runBudgetPlans: createFileRunBudgetPlanStore(f.root, () => undefined),
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('Unexpected HTTP generation');
          },
        }),
      });
      __setNativeRoutingPortsForTest(host.ports);
      installDeconLlmCoreProduction();
      cleanup.push(async () => {
        await host.close();
        unregister();
        __setNativeRoutingPortsForTest(undefined);
        setTaskSlotResolver(undefined);
        _setModelConfigDirForTest(null);
        __clearDeconLlmCoreForTest();
        revokePath(f.root);
      });
      const pipeline = getDeconLlmCore()!.createOperation!({
        projectPath: f.root,
        source: 'decon',
        invocationKey: 'decon:owned-purpose:sha256:content:sha256:derived',
        allowCreate: true,
        sourceRevisions: {
          'material:owned-purpose': 'sha256:content',
          'derived:owned-purpose': 'sha256:derived',
        },
      });
      const user = buildDeconFactsUserPrompt({
        dictionaryEntries: [],
        prevSynopses: [],
        derived,
        blocks: splitParagraphBlocks(derived),
        segment: { blockStart: 0, blockEnd: 1 },
      });
      const hash = createHash('sha256')
        .update(JSON.stringify([DECON_P1B_SYSTEM_PROMPT, user]))
        .digest('hex');
      const run = pipeline.generateText({
        slot: 'extraction',
        system: DECON_P1B_SYSTEM_PROMPT,
        user,
        requestKey: `p1b:2:call-sha256:${hash}`,
        jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' },
      });
      if (kind !== 'empty') {
        const response = await run;
        expect(parseDeconFactsSegmentResponse(response.text)?.output).toEqual(value);
        expect(parseDeconFactsSegmentResponse(response.text)?.droppedMalformed).toBe(0);
      } else await expect(run).rejects.toThrow();
      const db = new Database(join(f.root, '.orison/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const rows = db
          .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
          .all() as { status: string; usage_json: string; outcome_json: string }[];
        expect(rows).toHaveLength(1);
        const outcome = JSON.parse(rows[0].outcome_json),
          usage = JSON.parse(rows[0].usage_json);
        expect(outcome.runBudget.bound.maxVisibleRounds).toBe(2);
        expect(outcome.runBudget.reservedTokens).toBe(65536);
        const bindings = db
          .prepare(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=(SELECT conversation_id FROM closure_pi_attempts LIMIT 1)',
          )
          .all() as { binding_json: string }[];
        const controls = bindings.map((row) =>
          JSON.parse(JSON.parse(row.binding_json).authority.revisions['closure.turn-controls']),
        );
        expect(
          controls.some((control) => control.jsonCompletionAllowance?.source === 'decon-p1b-facts'),
        ).toBe(true);
        expect(controls.every((control) => control.generation?.outputSchema === undefined)).toBe(
          true,
        );
        if (kind !== 'empty') {
          expect(rows[0].status).toBe('settled');
          expect(outcome.cliUsageComplete).toBe(true);
          expect(outcome.runBudget.settledTokens).toBe(
            kind === 'complete' ? 16 : kind === 'repair' ? 32 : 48,
          );
        } else {
          expect(rows[0].status).not.toBe('settled');
          expect(outcome.cliUsageComplete).toBe(false);
          expect(outcome.runBudget.settledTokens).toBeUndefined();
          expect(usage.input).toBeGreaterThanOrEqual(20);
          expect(usage.output).toBeGreaterThanOrEqual(12);
        }
        expect(f.remote.requests).toHaveLength(kind === 'complete' ? 1 : kind === 'repair' ? 2 : 3);
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM tasks WHERE json_extract(record,'$.kind')='pi.tool'",
            )
            .get(),
        ).toEqual({ n: 0 });
        expect(db.prepare('SELECT COUNT(*) AS n FROM closure_pi_occurrences').get()).toEqual({
          n: 0,
        });
        expect(
          f.queries
            .filter((query) => query?.outputFormat)
            .every((query) => query?.maxTurns === undefined),
        ).toBe(true);
      } finally {
        db.close();
      }
    },
    60_000,
  );
});

suite('reader-audit purpose through actual consumer, prepared SDK and native SQLite', () => {
  it.each([false, true])(
    'preserves exact text, business parsing and native accounting; changed=%s',
    async (changed) => {
      const value = {
        verdict: 'pass',
        summary: 'A grounded owned review.',
        dimensions: [
          {
            name: 'authenticity',
            findings: [
              {
                severity: 'warn',
                quote: 'Ada opens the watch.',
                location: 'paragraph 1',
                explanation: 'Owned fixture asks for verification.',
                flag: 'needs-verification',
                basis: 'model-knowledge',
              },
            ],
          },
        ],
        reasons: [],
      };
      const originalText = JSON.stringify(value, null, 2);
      const f = await preparedPurposeFixture([
        { text: originalText, stopReason: 'end_turn' },
        formatResponse(changed ? { ...value, summary: 'Changed by second response' } : value),
      ]);
      allowPath(f.root);
      _setModelConfigDirForTest(join(f.root, 'owned-config'));
      routing.model = {
        protocol: 'claude-code-cli',
        keyId: 'owned-p1b',
        modelId: 'haiku',
        cliExecutable: f.executable,
        cliConfigRef: f.settings,
        configuredMaxOutputTokens: 8192,
        capability: 'text',
        baseUrl: f.remote.url,
        apiKey: 'owned-loopback-only',
      };
      setTaskSlotResolver(() => ({ keyId: 'owned-p1b', modelId: 'haiku' }));
      const unregister = registerCliProviderAdapter(f.adapter);
      const host = await openClosureDialogueHost({
        projectPath: f.root,
        resolveExternalModel: (ref) => ({ ...routing.model, ...ref }) as ResolvedModel,
        resolveExternalTurnMode: () => 'text-only',
        runBudgetPlans: createFileRunBudgetPlanStore(f.root, () => undefined),
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('Unexpected HTTP generation');
          },
        }),
      });
      __setNativeRoutingPortsForTest(host.ports);
      cleanup.push(async () => {
        await host.close();
        unregister();
        __setNativeRoutingPortsForTest(undefined);
        setTaskSlotResolver(undefined);
        _setModelConfigDirForTest(null);
        revokePath(f.root);
      });
      const capture = captureNativeOperation(
        {
          projectPath: f.root,
          roles: { 'multi-review': { slot: 'multi-review' } },
          runPlan: { planId: 'owned-reader-plan' },
        },
        () => ({ ceilingTokens: 100000 }),
      );
      const key = 'chain:chapter:owned:node:multi-review-agent:revision:1:call:1';
      const generate = async (user: string, system: string) =>
        host.ports.runNativeOperationRoot!({
          projectPath: f.root,
          source: 'chapter-chain',
          invocationKey: key,
          attempt: 1,
          rootCallKey: key + '#1',
          role: 'multi-review',
          capture,
          userContent: user,
          systemPrompt: system,
          jsonCompletionAllowance: { version: 1, source: 'reader-audit-json-repair' },
        });
      if (changed)
        await expect(
          generate('Owned exact native reader request', 'Owned reader'),
        ).rejects.toThrow();
      else {
        const node = createReaderAuditNode({
          taskType: 'multi-review',
          generate: async (messages, system, tools, signal, options) => {
            expect(tools).toEqual([]);
            expect(signal.aborted).toBe(false);
            expect(options?.nativeJsonCompletion).toEqual({
              version: 1,
              source: 'reader-audit-json-repair',
            });
            const result = await generate(messages.at(-1)!.content, system);
            expect(result.content).toBe(originalText);
            return { content: result.content, finishReason: 'stop' };
          },
        });
        const run: RunSnapshot = {
          runId: 'owned-reader',
          status: 'running',
          currentNodeId: null,
          projectPath: f.root,
          completedNodes: [],
          pendingNodes: [],
          artifacts: {
            'draft.initial': { text: 'Ada opens the watch.', wordCount: 5 },
            scene_graph: { nodes: [] },
            chapter_brief: { goal: 'Owned choice' },
          },
          review: null,
          archive: null,
          delivery: null,
          feedback: null,
        };
        const result = await node.run({ run, requirement: '' });
        // Real business clamp still applies after exact wire equality; no adapter projection.
        expect(result.artifact).toEqual({
          ...value,
          dimensions: [
            {
              ...value.dimensions[0],
              findings: [{ ...value.dimensions[0].findings[0], severity: 'info' }],
            },
          ],
        });
      }
      const db = new Database(join(f.root, '.orison/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const rows = db
          .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
          .all() as { status: string; usage_json: string; outcome_json: string }[];
        expect(rows).toHaveLength(1);
        const outcome = JSON.parse(rows[0].outcome_json),
          usage = JSON.parse(rows[0].usage_json);
        expect(outcome.runBudget.bound.maxVisibleRounds).toBe(2);
        expect(f.remote.requests).toHaveLength(2);
        expect(usage.input).toBe(20);
        expect(usage.output).toBe(12);
        if (changed) {
          expect(rows[0].status).toBe('unknown');
          expect(outcome.cliUsageComplete).toBe(false);
          expect(outcome.reason).toContain('format-text-mismatch');
          expect(outcome.runBudget.settledTokens).toBeUndefined();
          expect(outcome.runBudget.reservedTokens).toBe(12500);
        } else {
          expect(rows[0].status).toBe('settled');
          expect(outcome.cliUsageComplete).toBe(true);
          expect(outcome.runBudget.settledTokens).toBe(32);
        }
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM tasks WHERE json_extract(record,'$.kind')='pi.tool'",
            )
            .get(),
        ).toEqual({ n: 0 });
        expect(db.prepare('SELECT COUNT(*) AS n FROM closure_pi_occurrences').get()).toEqual({
          n: 0,
        });
      } finally {
        db.close();
      }
    },
    60_000,
  );
});
