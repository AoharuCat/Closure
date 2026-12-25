import { describe, expect, it } from 'vitest';
import { ARC_RECIPE_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeRecipeConstants';
import { createAuthorityAndAncestrySelectors } from '../../main/runtime/piDurable/dialogueHost/readSelectors/authorityAndAncestry';
import {
  assertNativeOperationToolsSettledInTx,
  NATIVE_TOOL_PRODUCER_REVISION,
} from '../../main/runtime/piDurable/nativeOperationTool';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

describe('legacy closure.arc-audit-recipe & record_arc_audit read-only compatibility', () => {
  it('retains ARC_RECIPE_REVISION constant and resolves ancestry for historical arc-audit conversations', () => {
    expect(ARC_RECIPE_REVISION).toBe('closure.arc-audit-recipe');

    const projectPath = 'C:/books/legacy-book';
    const actor = 'author-local';
    const binding = (scopeId: string, revisions: Record<string, string>) => ({
      scopeId,
      inputRevision: 1,
      basisEpoch: 1,
      cancelGeneration: 2,
      permissions: ['readonly'],
      revisions,
    });

    const host = {
      authority: {
        adjudicateInTx: (_tx: unknown, _kind: string, id: string) =>
          id === '10'
            ? {
                ok: true as const,
                binding: binding('10', {
                  [ARC_RECIPE_REVISION]: JSON.stringify({ version: 1, legacy: true }),
                  'origin-parent-conversation': '9',
                }),
              }
            : { ok: true as const, binding: binding('9', {}) },
      },
    };

    const tx = {
      getSync: (_sql: string, id: number) => ({
        record: JSON.stringify({ id }),
      }),
      allSync: (sql: string) =>
        sql.includes("map_kind='child'") ? [{ parent_business_id: null }] : [],
    };

    const selectors = createAuthorityAndAncestrySelectors(projectPath, actor);
    const parents = selectors.readNativeParentsInTx(
      host as never,
      tx as unknown as BetterSqliteTransactionContext,
      '10',
    );
    expect(parents).toEqual([{ conversationId: '9', cancelGeneration: 2 }]);
  });

  it('allows historical confirmed record_arc_audit occurrence rows read-only and rejects corrupt evidence', () => {
    const operation = {
      projectPath: 'C:/books/legacy-book',
      sessionId: 'sess-legacy',
      originalRequestId: 'req-legacy',
    };
    const producer = {
      version: 1,
      operation,
      role: 'chain-mutation',
      conversationId: '10',
      requestId: 'req-arc',
      invocationKey: 'arc-audit:legacy',
      toolId: 'record_arc_audit',
      paramsHash: 'a'.repeat(64),
      manifestRevision: 'm-legacy',
      lineage: [operation],
      params: {},
    };
    const makeTx = (evidence: unknown) =>
      ({
        allSync: () => [
          {
            occurrence_key: 'legacy-key',
            session_id: 'sess-legacy',
            tool_id: 'record_arc_audit',
            params_hash: producer.paramsHash,
            manifest_revision: producer.manifestRevision,
            status: 'confirmed',
            authority_json: JSON.stringify({
              revisions: { [NATIVE_TOOL_PRODUCER_REVISION]: JSON.stringify(producer) },
            }),
            result_json: JSON.stringify({ output: 'archived', metadata: { ok: true } }),
            evidence_json: JSON.stringify(evidence),
          },
        ],
      }) as unknown as BetterSqliteTransactionContext;

    expect(() =>
      assertNativeOperationToolsSettledInTx(
        makeTx({
          kind: 'native-arc-audit-publication',
          version: 1,
          toolId: 'record_arc_audit',
        }),
        [operation],
      ),
    ).not.toThrow();

    expect(() =>
      assertNativeOperationToolsSettledInTx(
        makeTx({ kind: 'unexpected-corrupt-kind', toolId: 'record_arc_audit' }),
        [operation],
      ),
    ).toThrow('native-arc-original-record-mismatch');
  });
});
