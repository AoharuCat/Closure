import { afterEach, describe, expect, it, vi } from 'vitest';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { WORKBENCH_INPUT_KIND } from '@closure/pi-runtime-host/runtime/piDurable/workbenchMessages';
import { createGenerationBeforeRequestHook } from '../../main/runtime/piDurable/dialogueHost/tools/generationBeforeRequestHook';

vi.mock('@closure/storage-engine/db', async (original) => {
  const actual = await original<typeof import('@closure/storage-engine/db')>();
  return {
    ...actual,
    closeDb: () => undefined,
    getDb: () => {
      throw new Error('unexpected machine DB use');
    },
  };
});

const adapters: BetterSqliteAdapter[] = [];
afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.close();
});

const PROJECT = '/tmp/proj-compaction-workbench';
const CONV_ID = '17515';
const TASK_ID = 17732;
const ROOT_REQ_ID = 'root-req-1';
const SUPPLEMENT_SUB_ID = 17622;
const SUPPLEMENT_ENTRY_ID = 17731;
const SUPPLEMENT_TEXT = '补充要求：第十章加强渡口纵火前后的紧张感。';

function buildFixture(opts: {
  compaction?: { id: number; head: number; summaryText: string };
  lcmSummary?: { entryId: string; text: string | undefined; suppressedReason?: string };
  lcmRevokedOmitted?: string[];
  lcmTailMessages?: { role: string; content: string }[];
  lcmDropSummary?: boolean;
}) {
  const adapter = BetterSqliteAdapter.open(':memory:');
  adapters.push(adapter);

  const supplementData = {
    id: 'supp-1',
    text: SUPPLEMENT_TEXT,
    target: {
      operation: {
        projectPath: PROJECT,
        sessionId: 'sess-1',
        originalRequestId: ROOT_REQ_ID,
      },
      conversationId: CONV_ID,
      taskId: '17700',
      attemptId: 'att-1',
      inputRevision: 1,
    },
  };
  const supplementMessage = { role: 'user', content: SUPPLEMENT_TEXT };
  const compactionSummaryMessage = opts.compaction
    ? {
        role: 'user',
        content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${opts.compaction.summaryText}\n</summary>`,
      }
    : undefined;
  const cutoff = opts.compaction ? opts.compaction.id + 1 : SUPPLEMENT_ENTRY_ID + 1;

  adapter.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync(
      'CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT);' +
        'CREATE TABLE tasks(id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT);',
    );
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      SUPPLEMENT_ENTRY_ID,
      Number(CONV_ID),
      JSON.stringify({
        id: SUPPLEMENT_ENTRY_ID,
        conversationId: Number(CONV_ID),
        kind: WORKBENCH_INPUT_KIND,
        data: supplementData,
        model: [supplementMessage],
      }),
    );
    if (opts.compaction && compactionSummaryMessage) {
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        opts.compaction.id,
        Number(CONV_ID),
        JSON.stringify({
          id: opts.compaction.id,
          conversationId: Number(CONV_ID),
          kind: 'pi.compaction',
          head: opts.compaction.head,
          model: [compactionSummaryMessage],
        }),
      );
    }
    tx.runSync(
      'INSERT INTO tasks VALUES(?,?,?)',
      TASK_ID,
      Number(CONV_ID),
      JSON.stringify({
        id: TASK_ID,
        conversationId: Number(CONV_ID),
        kind: 'pi.generation',
        state: { checkpoint: { cutoff, model: { provider: 'openai', modelId: 'gpt-test' } } },
      }),
    );
  });

  const submittedWrites: unknown[] = [];
  const recordedMemos = new Map<string, unknown>();

  const host = {
    gateway: { models: { getModel: () => undefined } },
    toolErrorPolicies: new Map(),
    admittedFacts: new Map(),
    toolVisibility: new Map(),
    activeTurns: new Map(),
    runtime: {
      adapter,
      storage: {
        submission: async (id: number) =>
          id === SUPPLEMENT_SUB_ID
            ? {
                id: SUPPLEMENT_SUB_ID,
                type: 'input',
                status: 'placed',
                conversationId: Number(CONV_ID),
                requestId: 'workbench-input:supp-1',
                entry: SUPPLEMENT_ENTRY_ID,
              }
            : undefined,
      },
      authority: {
        adjudicateMirror: () => ({
          ok: true,
          binding: {
            scope: 'conversation',
            scopeId: CONV_ID,
            actor: 'test-actor',
            projectPath: PROJECT,
            inputRevision: 1,
            cancelGeneration: 0,
            basisEpoch: 1,
            permissions: ['execution'],
            revisions: {},
          },
        }),
      },
      harness: {
        conversation: async () => ({
          submit: async (payload: unknown) => {
            submittedWrites.push(payload);
            return { id: 999 };
          },
          context: async () => ({ entries: [], messages: [] }),
        }),
      },
      lcm: {
        assembleView: async () => {
          if (opts.lcmDropSummary) {
            return {
              conversationId: CONV_ID,
              summary: null,
              tail: [],
              pinnedPrefixTokens: 0,
              tokenEstimate: 10,
              pairingAdjusted: [],
              requiredPreserved: [],
              revokedOmitted: ['other-entry'],
            };
          }
          if (!opts.lcmSummary) return undefined;
          return {
            conversationId: CONV_ID,
            summary: {
              entryId: opts.lcmSummary.entryId,
              text: opts.lcmSummary.text,
              suppressedReason: opts.lcmSummary.suppressedReason,
              firstKept: String(opts.compaction?.head ?? 17784),
              depth: 0,
            },
            tail: (opts.lcmTailMessages ?? []).map((msg, idx) => ({
              conversationId: CONV_ID,
              entryId: String(17900 + idx),
              kind: 'pi.user',
              messages: [{ message: msg }],
            })),
            pinnedPrefixTokens: 0,
            tokenEstimate: 100,
            pairingAdjusted: [],
            requiredPreserved: [],
            revokedOmitted: opts.lcmRevokedOmitted ?? [],
          };
        },
      },
    },
  };

  const hook = createGenerationBeforeRequestHook(
    {
      actor: 'test-actor',
      enhancedPreflightChecks: new Map(),
      enhancedPreflightConversations: new Set(),
      externalTurns: new Map(),
      log: () => undefined,
      now: () => 1_700_000_000_000,
      operationBinders: new Map(),
      projectPath: PROJECT,
      sourceValidators: new Map(),
      toolOriginalRequests: new Map([[CONV_ID, ROOT_REQ_ID]]),
    } as never,
    {
      enhancedConversationService: async () => ({
        readConversationVisibility: async () => ({ conversationId: CONV_ID, privateEntries: [] }),
      }),
      enhancedSolverVisibility: new Set(),
    } as never,
    {
      stepRequestStartMs: new Map(),
      guards: {
        qualifyWorkbenchToolInputs: vi.fn(),
        qualifyToolVisibility: vi.fn(),
        assertToolVisibilityAuthority: vi.fn(),
        retainToolRefreshFailure: vi.fn(),
        assertToolErrorPolicyOwner: vi.fn(),
        publishPreparedContextUsage: vi.fn(async () => undefined),
      } as never,
    },
  )(host as never);

  const api = {
    conversationId: Number(CONV_ID),
    taskId: TASK_ID,
    snapshot: async () => ({ run: { taskId: TASK_ID, inputs: [SUPPLEMENT_SUB_ID] } }),
    memo: async (key: string, value: unknown) => {
      recordedMemos.set(key, value);
      return value;
    },
  };

  return {
    hook,
    api,
    supplementMessage,
    compactionSummaryMessage,
    submittedWrites,
    recordedMemos,
  };
}

describe('generationBeforeRequestHook workbench-input compaction admission', () => {
  it('still throws workbench-input-not-in-prepared-request when an uncompacted supplement is dropped', async () => {
    const f = buildFixture({
      compaction: { id: 17750, head: SUPPLEMENT_ENTRY_ID, summaryText: 'Older history only' },
    });
    await expect(
      f.hook(
        { messages: [f.compactionSummaryMessage as never] } as never,
        f.api as never,
        {} as never,
      ),
    ).rejects.toThrow('workbench-input-not-in-prepared-request');
  });

  it('passes pre-LCM and post-LCM cleanly when pi.compaction legitimately compacted the supplement (entryId < firstKept)', async () => {
    const f = buildFixture({
      compaction: { id: 17800, head: 17784, summaryText: '已压缩第十章补充指令与前序工具结果。' },
      lcmSummary: { entryId: '17800', text: '已压缩第十章补充指令与前序工具结果。' },
    });
    const prepared = await f.hook(
      {
        messages: [
          { role: 'system', content: 'sys' } as never,
          f.compactionSummaryMessage as never,
        ],
      } as never,
      f.api as never,
      {} as never,
    );
    expect(
      prepared.messages.some(
        (m) => typeof m.content === 'string' && m.content.includes('已压缩第十章补充指令'),
      ),
    ).toBe(true);
    expect(f.submittedWrites).toContainEqual(
      expect.objectContaining({
        requestId: `workbench-admission:${TASK_ID}`,
        entry: {
          kind: 'closure.workbench-admission',
          data: { taskId: TASK_ID, entries: [SUPPLEMENT_ENTRY_ID] },
        },
      }),
    );
    expect(f.recordedMemos.get(PREPARATION_ORIGIN_MEMO)).toMatchObject({
      version: 1,
      kind: 'generic',
      conversationId: Number(CONV_ID),
      taskId: TASK_ID,
      inputs: [SUPPLEMENT_SUB_ID],
    });
  });

  it('fails closed when the compaction summary covering the supplement is missing from pre-LCM or dropped post-LCM', async () => {
    const fPre = buildFixture({
      compaction: { id: 17800, head: 17784, summaryText: 'Summary' },
    });
    await expect(
      fPre.hook(
        { messages: [{ role: 'user', content: 'unrelated' } as never] } as never,
        fPre.api as never,
        {} as never,
      ),
    ).rejects.toThrow('workbench-input-not-in-prepared-request');

    const fPost = buildFixture({
      compaction: { id: 17800, head: 17784, summaryText: 'Summary' },
      lcmDropSummary: true,
    });
    await expect(
      fPost.hook(
        { messages: [fPost.compactionSummaryMessage as never] } as never,
        fPost.api as never,
        {} as never,
      ),
    ).rejects.toThrow('workbench-input-not-in-final-prepared-request');
  });

  it('rejects empty summaryText, short substring collisions, and unrevoked suppressedReason post-LCM', async () => {
    const fEmpty = buildFixture({
      compaction: { id: 17800, head: 17784, summaryText: 'Summary' },
      lcmSummary: { entryId: '17800', text: '' },
      lcmTailMessages: [{ role: 'user', content: 'unrelated tail user message' }],
    });
    await expect(
      fEmpty.hook(
        { messages: [fEmpty.compactionSummaryMessage as never] } as never,
        fEmpty.api as never,
        {} as never,
      ),
    ).rejects.toThrow('workbench-input-not-in-final-prepared-request');

    const fShort = buildFixture({
      compaction: { id: 17800, head: 17784, summaryText: 'Summary' },
      lcmSummary: { entryId: '17800', text: '   ' },
      lcmTailMessages: [{ role: 'user', content: '   ' }],
    });
    await expect(
      fShort.hook(
        { messages: [fShort.compactionSummaryMessage as never] } as never,
        fShort.api as never,
        {} as never,
      ),
    ).rejects.toThrow('workbench-input-not-in-final-prepared-request');

    // suppressedReason set, but the supplement entry itself was NOT revoked -> MUST still fail closed.
    const fSuppressedUnrevoked = buildFixture({
      compaction: { id: 17800, head: 17784, summaryText: 'Summary' },
      lcmSummary: { entryId: '17800', text: undefined, suppressedReason: 'other-entry-revoked' },
      lcmRevokedOmitted: ['99999'],
    });
    await expect(
      fSuppressedUnrevoked.hook(
        { messages: [fSuppressedUnrevoked.compactionSummaryMessage as never] } as never,
        fSuppressedUnrevoked.api as never,
        {} as never,
      ),
    ).rejects.toThrow('workbench-input-not-in-final-prepared-request');

    // suppressedReason set AND this exact supplement entry IS explicitly revoked -> passes cleanly.
    const fSuppressedRevoked = buildFixture({
      compaction: { id: 17800, head: 17784, summaryText: 'Summary' },
      lcmSummary: { entryId: '17800', text: undefined, suppressedReason: 'entry-revoked' },
      lcmRevokedOmitted: [String(SUPPLEMENT_ENTRY_ID)],
    });
    const res = await fSuppressedRevoked.hook(
      { messages: [fSuppressedRevoked.compactionSummaryMessage as never] } as never,
      fSuppressedRevoked.api as never,
      {} as never,
    );
    expect(res.messages).toBeDefined();
  });
});
