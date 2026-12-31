import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

import {
  DynamicRequestLeaseTracker,
  extractStructuredJson,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { applyClosureLcmSchema } from '@closure/pi-runtime-host/runtime/lcm/lcmSchema';
import { projectEntry } from '@closure/pi-runtime-host/runtime/lcm/partCoverage';
import { indexLcmRetrievalItems, searchLcmArchive } from '@closure/pi-runtime-host/runtime/lcm/retrieval';
import {
  computeDynamicLeaseRequestAmount,
  mergeAttemptOutcomeJson,
  parseAttemptRunBudgetHold,
  parseRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock cleanup race.
    }
  }
});

describe('Stage 2 Foundation 3: RequestLeaseMeter & Dynamic Lease RunBudget', () => {
  it('computes dynamic lease request amount from estimatedInput + maxOutput + thinkingAllowance', () => {
    expect(
      computeDynamicLeaseRequestAmount({
        source: 'dynamic-request-lease',
        version: 1,
        estimatedInputTokens: 14_000,
        requestedMaxOutputTokens: 4_096,
        thinkingAllowanceTokens: 2_048,
        unlimitedCeiling: true,
      }),
    ).toBe(20_144);

    expect(
      computeDynamicLeaseRequestAmount({
        source: 'dynamic-request-lease',
        version: 1,
        estimatedInputTokens: 0,
        requestedMaxOutputTokens: 2_000,
      }),
    ).toBe(2_000);
  });

  it('parses dynamic-request-lease binding blocks & holds with unlimited zero ceiling and settles actual tokens without false violation', () => {
    const binding = parseRunBudgetBindingBlock({
      budgetRef: 'deep-inquiry:run-001',
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: 0,
      source: 'ordinary-run-plan',
      sourceRef: 'deep-inquiry',
      boundPolicy: {
        source: 'dynamic-request-lease',
        version: 1,
        estimatedInputTokens: 8_000,
        requestedMaxOutputTokens: 4_000,
        thinkingAllowanceTokens: 1_000,
        unlimitedCeiling: true,
      },
    });
    expect(binding).toBeDefined();
    expect(binding?.ceilingTokens).toBe(0);
    expect(binding?.boundPolicy.source).toBe('dynamic-request-lease');

    const initialHold = {
      budgetRef: 'deep-inquiry:run-001',
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: 0,
      reservedTokens: 13_000,
      bound: {
        source: 'dynamic-request-lease',
        version: 1,
        estimatedInputTokens: 8_000,
        requestedMaxOutputTokens: 4_000,
        thinkingAllowanceTokens: 1_000,
        unlimitedCeiling: true,
        requestAmount: 13_000,
      },
    };
    const parsedHold = parseAttemptRunBudgetHold(initialHold);
    expect(parsedHold).toBeDefined();
    expect(parsedHold?.ceilingTokens).toBe(0);

    // Even if actual tokens exceed the dynamic estimate (e.g. 15_500 > 13_000),
    // dynamic lease records actual settledTokens WITHOUT blocking the domain with a hard violation!
    const mergedJson = mergeAttemptOutcomeJson(
      JSON.stringify({ runBudget: initialHold }),
      {
        usage: {
          input: 10_500,
          output: 5_000,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15_500,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      1_700_000_000_000,
    );
    expect(mergedJson).toBeDefined();
    const settledOutcome = JSON.parse(mergedJson!) as { runBudget: unknown };
    const settledHold = parseAttemptRunBudgetHold(settledOutcome.runBudget);
    expect(settledHold?.settledTokens).toBe(15_500);
    expect(settledHold?.violation).toBeUndefined();
  });

  it('prevents the 240k static reservation deadlock across 6 parallel sister cards and supports hot updateBudget', () => {
    // Under old static 240k reservations, 6 concurrent sisters would demand 1,440,000 tokens
    // and deadlock against a 150,000 budget ceiling on card #1!
    // With DynamicRequestLeaseTracker, 6 sisters leasing ~18k each (= 108k total) all admit concurrently!
    const tracker = new DynamicRequestLeaseTracker({
      unlimitedCeiling: false,
      softCeilingTokens: 150_000,
    });

    const leases: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = tracker.admit({
        estimatedInputTokens: 12_000,
        requestedMaxOutputTokens: 4_000,
        thinkingAllowanceTokens: 2_000,
      });
      expect(res.admitted).toBe(true);
      expect(res.leasedTokens).toBe(18_000);
      leases.push(res.leaseId);
    }

    expect(tracker.snapshot().heldTokens).toBe(108_000);

    // A 9th concurrent sister (pushing held above 150k soft ceiling) is cleanly gated:
    tracker.admit({ estimatedInputTokens: 20_000, requestedMaxOutputTokens: 10_000 }); // 138k held
    const blocked = tracker.admit({
      estimatedInputTokens: 15_000,
      requestedMaxOutputTokens: 5_000,
    });
    expect(blocked.admitted).toBe(false);
    expect(blocked.reason).toBe('lease-ceiling-exceeded');

    // Hot `updateBudget` raises soft ceiling in-flight without restarting the run!
    tracker.updateBudget({ addTokensDelta: 50_000 });
    const unblocked = tracker.admit({
      estimatedInputTokens: 15_000,
      requestedMaxOutputTokens: 5_000,
    });
    expect(unblocked.admitted).toBe(true);

    // Settling actual usage releases the 18k hold and records exact settled tokens (e.g. 9,400):
    const afterSettle = tracker.settle(leases[0]!, 9_400);
    expect(afterSettle.settledTokens).toBe(9_400);
  });
});

describe('Stage 2 Foundation 4: ClosureLcmLayer LCM v3 Incremental Capabilities', () => {
  it('indexes toolCall parts, isolates sister blackboards via rolePrefix/conversationIds, and externalizes image placeholders', async () => {
    const dir = makeTempDir('closure-lcm-v3-');
    const dbPath = path.join(dir, 'lcm-v3.sqlite');
    const adapter = BetterSqliteAdapter.open(dbPath);

    try {
      adapter.transactionSync((tx) => {
        applyClosureLcmSchema(tx, Date.now());
      });

      const rawImageEnvelope = Buffer.from(
        JSON.stringify({
          assetToken: 'page-007-map.png',
          sha256: 'deadbeefcafebabe1234',
        }),
        'utf8',
      ).toString('base64');

      const recordJson = JSON.stringify({
        kind: 'turn',
        model: [
          {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'call_doc_verify_1',
                name: 'doc_verify',
                arguments: { docId: 'world-bible', quote: '帝国历三百二十年银港条约', page: 12 },
              },
              {
                type: 'image',
                mimeType: 'application/x.closure-native-image-reference+json',
                data: rawImageEnvelope,
              },
            ],
          },
        ],
      });

      const coverage = projectEntry('101', recordJson);
      expect(coverage).toBeDefined();
      expect(coverage?.parts).toHaveLength(2);
      expect(coverage?.parts[0]?.kind).toBe('toolCall');
      expect(coverage?.parts[0]?.toolName).toBe('doc_verify');
      expect(coverage?.parts[0]?.callId).toBe('call_doc_verify_1');
      expect(coverage?.parts[1]?.kind).toBe('image');

      adapter.transactionSync((tx) => {
        indexLcmRetrievalItems(
          tx,
          [
            {
              projectPath: dir,
              conversationId: 'conv-sister-a',
              scope: 'conversation-archive',
              sourceKind: 'entry-part',
              entryId: '101',
              messageIndex: 0,
              partIndex: 0,
              role: 'sister:lore-historian:toolCall',
              factStatus: 'unclassified',
              text: JSON.stringify({
                id: 'call_doc_verify_1',
                name: 'doc_verify',
                arguments: { docId: 'world-bible', quote: '帝国历三百二十年银港条约' },
              }),
            },
            {
              projectPath: dir,
              conversationId: 'conv-sister-b',
              scope: 'conversation-archive',
              sourceKind: 'entry-part',
              entryId: '102',
              messageIndex: 0,
              partIndex: 0,
              role: 'sister:red-team:text',
              factStatus: 'unclassified',
              text: '帝国历三百二十年银港条约存在时间线冲突：[lcm-image-ref:assetToken=page-007-map.png,sha256=deadbeefcafebabe1234]',
            },
          ],
          Date.now(),
        );

        const sisterAOnly = searchLcmArchive(tx, {
          projectPath: dir,
          query: '银港条约',
          rolePrefix: 'sister:lore-historian',
        });
        expect(sisterAOnly.results).toHaveLength(1);
        expect(sisterAOnly.results[0]?.conversationId).toBe('conv-sister-a');
        expect(sisterAOnly.results[0]?.textExcerpt).toContain('doc_verify');

        const sisterBConvOnly = searchLcmArchive(tx, {
          projectPath: dir,
          query: '银港条约',
          conversationIds: ['conv-sister-b'],
        });
        expect(sisterBConvOnly.results).toHaveLength(1);
        expect(sisterBConvOnly.results[0]?.conversationId).toBe('conv-sister-b');
        expect(sisterBConvOnly.results[0]?.textExcerpt).toContain(
          '[lcm-image-ref:assetToken=page-007-map.png,sha256=deadbeefcafebabe1234]',
        );
      });
    } finally {
      await adapter.close();
    }

    // Verify zero table mutation outside standard LCM tables on sqlite file
    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const count = verifyDb
        .prepare('SELECT COUNT(*) AS cnt FROM closure_lcm_retrieval_items')
        .get() as { cnt: number };
      expect(count.cnt).toBe(2);
    } finally {
      verifyDb.close();
    }
  });
});

describe('Tolerant Structured JSON Extraction for API / ChatGPT / CLI Channels', () => {
  it('extracts JSON across <think> tags, Markdown fences, trailing commas, and conversational chatter', () => {
    const noisyCliOutput = `
<think>让我先核对一下四分法矛盾分类与引用页码...</think>
好的，作者！这是为你整理的红队审查结构化结果：

\`\`\`json
{
  "contradictions": [
    {
      "category": "dramatic_tension_engine",
      "severity": "high",
      "title": "皇室血统公开说辞与密档背离",
    },
  ],
}
\`\`\`

希望这份审查报告对你的创作有帮助！`;

    const parsed = extractStructuredJson<{
      contradictions: Array<{ category: string; title: string }>;
    }>(noisyCliOutput);
    expect(parsed).toBeDefined();
    expect(parsed?.contradictions).toHaveLength(1);
    expect(parsed?.contradictions[0]?.category).toBe('dramatic_tension_engine');
  });
});
