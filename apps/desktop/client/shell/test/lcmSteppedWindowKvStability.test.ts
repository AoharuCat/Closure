import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import {
  dbPathIn,
  makeLcmLayer,
  makeTempDir,
  openLcmFixture,
  rmBestEffort,
} from './lcm/lcmFixture';

const dir = makeTempDir('lcm-stepped-window-kv-');
afterAll(() => rmBestEffort(dir));

function hashEntries(entries: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

describe('LCM assembleView stepped sliding window KV-Cache stability (P1-12B)', () => {
  it('folds to <= 85% hysteresis target on overflow and keeps prior history prefix byte-identical for 3+ subsequent turns without breaking tool pairs or signed reasoning', async () => {
    const fixture = await openLcmFixture({
      dbPath: dbPathIn(dir, 'stepped-kv.sqlite'),
      projectPath: path.join(dir, 'project'),
    });

    try {
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();
      const maxTokens = 4_800;
      const hysteresisTarget = Math.floor(maxTokens * 0.85);

      const appendToolTurn = async (
        turn: number,
        toolChars: number,
        withSignedThinking = false,
      ) => {
        const callId = `call-step-${turn}`;
        const toolPayload = `TURN_${turn}_HEAD ${'a'.repeat(toolChars)} TURN_${turn}_TAIL`;
        const tsBase = turn * 1000;

        await fixture.conv
          .submit(
            {
              type: 'write',
              requestId: `w-user-${turn}`,
              entry: {
                kind: 'pi.user',
                model: [{ role: 'user', content: `Turn ${turn} prompt`, timestamp: tsBase }],
              },
            },
            BACKGROUND_CONTEXT,
          )
          .then((s) => s.wait(BACKGROUND_CONTEXT));

        await fixture.conv
          .submit(
            {
              type: 'write',
              requestId: `w-asst-${turn}`,
              entry: {
                kind: 'pi.assistant',
                model: [
                  fauxAssistantMessage(
                    [
                      ...(withSignedThinking
                        ? [
                            {
                              ...fauxThinking(`chain-${turn}`),
                              thinkingSignature: `sig-step-${turn}`,
                            },
                          ]
                        : []),
                      fauxToolCall('recall_story', { query: `q-${turn}` }, { id: callId }),
                    ],
                    { stopReason: 'toolUse', responseId: `r-call-${turn}`, timestamp: tsBase + 1 },
                  ),
                ],
              },
            },
            BACKGROUND_CONTEXT,
          )
          .then((s) => s.wait(BACKGROUND_CONTEXT));

        await fixture.conv
          .submit(
            {
              type: 'write',
              requestId: `w-tool-${turn}`,
              entry: {
                kind: 'pi.tool-result',
                model: [
                  {
                    role: 'toolResult',
                    toolCallId: callId,
                    toolName: 'recall_story',
                    content: [{ type: 'text', text: toolPayload }],
                    isError: false,
                    timestamp: tsBase + 2,
                  },
                ],
              },
            },
            BACKGROUND_CONTEXT,
          )
          .then((s) => s.wait(BACKGROUND_CONTEXT));
      };

      const snapshots: Array<{
        turn: number;
        tokenEstimate: number;
        foldedIds: readonly string[];
        tail: readonly unknown[];
        pairingAdjusted: readonly string[];
      }> = [];

      // Turn 1-4 push over maxTokens (~1300 tokens/turn); Turn 5-8 add smaller tool outputs (~200 tokens/turn)
      // to verify post-fold hysteresis holds the exact same prefix for 3 consecutive turns.
      for (let turn = 1; turn <= 8; turn += 1) {
        const chars = turn <= 4 ? 4_200 : 600;
        await appendToolTurn(turn, chars, turn === 1);
        const view = await lcm.assembleView(fixture.conversationId, {
          limits: { maxTokens },
          overflowStrategy: 'trim-tool-results',
        });
        snapshots.push({
          turn,
          tokenEstimate: view.tokenEstimate,
          foldedIds: view.toolResultsFolded ?? [],
          tail: view.tail,
          pairingAdjusted: view.pairingAdjusted,
        });
      }

      const firstFoldIdx = snapshots.findIndex((s) => s.foldedIds.length > 0);
      expect(firstFoldIdx).toBeGreaterThanOrEqual(1);
      expect(firstFoldIdx + 3).toBeLessThan(snapshots.length);

      const triggerSnap = snapshots[firstFoldIdx]!;
      expect(triggerSnap.tokenEstimate).toBeLessThanOrEqual(hysteresisTarget);

      // Next 3 consecutive turns MUST preserve the exact same foldedIds & byte-identical history prefix
      const baselinePrefixLen = triggerSnap.tail.length;
      const baselineHash = hashEntries(triggerSnap.tail.slice(0, baselinePrefixLen));
      for (let offset = 1; offset <= 3; offset += 1) {
        const nextSnap = snapshots[firstFoldIdx + offset]!;
        expect(nextSnap.tokenEstimate).toBeLessThanOrEqual(maxTokens);
        expect(nextSnap.foldedIds).toEqual(triggerSnap.foldedIds);
        expect(hashEntries(nextSnap.tail.slice(0, baselinePrefixLen))).toBe(baselineHash);
        expect(nextSnap.pairingAdjusted).toEqual([]);
      }

      // Signed thinking block from turn 1 survived verbatim without mutation
      const finalSerialized = JSON.stringify(snapshots[snapshots.length - 1]!.tail);
      expect(finalSerialized).toContain('sig-step-1');
    } finally {
      await fixture.rt.close();
    }
  });
});
