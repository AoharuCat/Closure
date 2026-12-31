import type {
  PiAttemptRunBudgetResolution,
  PiInvocationCarrier,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
  readRunBudgetFromBindingJson,
  resolveSameTaskBudgetRef,
  scanConversationRunBudgetDomains,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { RB_MODEL_ID, mutateDb } from './runBudgetTestHarness';

function readAllSameTaskHoldJson(
  tx: BetterSqliteTransactionContext,
  taskId: string,
): Array<string | null> {
  const rows: Array<string | null> = [];
  let cursor = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const page = tx.allSync<{ rid: number; outcome_json: string | null }>(
      `SELECT rowid AS rid, outcome_json FROM closure_pi_attempts
       WHERE task_id = ? AND outcome_json IS NOT NULL AND rowid < ?
       ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
      taskId,
      cursor,
    );
    for (const row of page) rows.push(row.outcome_json);
    if (page.length <= RUN_BUDGET_TASK_HOLD_SCAN_LIMIT) break;
    cursor = page[page.length - 1]!.rid;
  }
  return rows;
}

export function sameTaskOnlySeam(
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
): PiAttemptRunBudgetResolution {
  const sameTask = resolveSameTaskBudgetRef(readAllSameTaskHoldJson(tx, carrier.task));
  if (sameTask.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: same-task attempt hold runBudget unparseable',
    };
  }
  return { kind: 'none' };
}

export function sourceOrderSeam(
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
): PiAttemptRunBudgetResolution {
  const conversationId = String(carrier.conversationId);
  const taskRows = tx.allSync<{ outcome_json: string | null }>(
    `SELECT outcome_json FROM closure_pi_attempts
     WHERE task_id = ? AND outcome_json IS NOT NULL
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT}`,
    carrier.task,
  );
  const sameTask = resolveSameTaskBudgetRef(taskRows.map((r) => r.outcome_json));
  if (sameTask.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: same-task attempt hold runBudget unparseable',
    };
  }
  if (sameTask.kind === 'ambiguous') {
    return {
      kind: 'refused',
      reason: `origin-ambiguous: task ${carrier.task} prior attempts hold ${sameTask.distinctRefs} distinct budget domains`,
    };
  }
  const bindingRows = tx.allSync<{ binding_json: string | null }>(
    `SELECT binding_json FROM closure_pi_bindings
     WHERE conversation_id = ?
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT}`,
    conversationId,
  );
  if (sameTask.kind === 'exact') {
    for (const row of bindingRows) {
      const read = readRunBudgetFromBindingJson(row.binding_json);
      if (read.kind === 'absent') continue;
      if (read.kind === 'corrupt') {
        return {
          kind: 'refused',
          reason: 'binding-corrupt: conversation binding runBudget unparseable',
        };
      }
      if (read.block.budgetRef === sameTask.budgetRef)
        return { kind: 'budget', binding: read.block };
    }
    return {
      kind: 'refused',
      reason: `origin-ambiguous: task ${carrier.task} original domain ${sameTask.budgetRef} not present among conversation ${conversationId} binding rows`,
    };
  }
  const scan = scanConversationRunBudgetDomains(bindingRows.map((r) => r.binding_json));
  if (scan.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: conversation binding runBudget unparseable',
    };
  }
  if (scan.kind === 'ambiguous') {
    return {
      kind: 'refused',
      reason: `origin-ambiguous: conversation ${conversationId} has ${scan.distinctDomains}+ distinct frozen budget domains and task ${carrier.task} has no same-task hold to establish its original run`,
    };
  }
  if (scan.kind === 'exhausted') {
    return {
      kind: 'refused',
      reason: `scan-exhausted: conversation ${conversationId} window saturated`,
    };
  }
  return scan.kind === 'none' ? { kind: 'none' } : { kind: 'budget', binding: scan.block };
}

export function boundedHistorySeam(
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
): PiAttemptRunBudgetResolution {
  const conversationId = String(carrier.conversationId);
  const sameTask = resolveSameTaskBudgetRef(readAllSameTaskHoldJson(tx, carrier.task));
  if (sameTask.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: same-task attempt hold runBudget unparseable',
    };
  }
  if (sameTask.kind === 'ambiguous') {
    return {
      kind: 'refused',
      reason: `origin-ambiguous: task ${carrier.task} prior attempts hold ${sameTask.distinctRefs} distinct budget domains`,
    };
  }
  const bindingRows = tx.allSync<{ binding_json: string | null }>(
    `SELECT binding_json FROM closure_pi_bindings
     WHERE conversation_id = ?
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
    conversationId,
  );
  if (sameTask.kind === 'exact') {
    const ordinaryPrefix = `run-budget:${conversationId}:`;
    const candidates = sameTask.budgetRef.startsWith(ordinaryPrefix)
      ? tx.allSync<{ binding_json: string | null }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ? ORDER BY rowid DESC',
          conversationId,
          sameTask.budgetRef.slice(ordinaryPrefix.length),
        )
      : bindingRows;
    for (const row of candidates) {
      const read = readRunBudgetFromBindingJson(row.binding_json);
      if (read.kind === 'absent') continue;
      if (read.kind === 'corrupt') {
        return {
          kind: 'refused',
          reason: 'binding-corrupt: conversation binding runBudget unparseable',
        };
      }
      if (read.block.budgetRef === sameTask.budgetRef)
        return { kind: 'budget', binding: read.block };
    }
    if (
      !sameTask.budgetRef.startsWith(ordinaryPrefix) &&
      bindingRows.length > RUN_BUDGET_DOMAIN_SCAN_LIMIT
    ) {
      return {
        kind: 'refused',
        reason: `scan-exhausted: conversation ${conversationId} binding-history window saturated (${RUN_BUDGET_DOMAIN_SCAN_LIMIT}+ rows); original domain ${sameTask.budgetRef} not provable within bounded window`,
      };
    }
    return {
      kind: 'refused',
      reason: `origin-ambiguous: task ${carrier.task} original domain ${sameTask.budgetRef} not present among conversation ${conversationId} binding rows`,
    };
  }
  const scan = scanConversationRunBudgetDomains(
    bindingRows.map((r) => r.binding_json),
    RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  );
  if (scan.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: conversation binding runBudget unparseable',
    };
  }
  if (scan.kind === 'ambiguous') {
    return {
      kind: 'refused',
      reason: `origin-ambiguous: conversation ${conversationId} has ${scan.distinctDomains}+ distinct frozen budget domains`,
    };
  }
  if (scan.kind === 'exhausted') {
    return {
      kind: 'refused',
      reason: `scan-exhausted: conversation ${conversationId} binding-history window saturated (${scan.windowLimit}+ rows)`,
    };
  }
  return scan.kind === 'none' ? { kind: 'none' } : { kind: 'budget', binding: scan.block };
}

export const seededHoldJson = (
  budgetRef: string,
  reservedTokens: number,
  settledTokens?: number,
  ceilingTokens = 10_000_000,
): string =>
  JSON.stringify({
    runBudget: {
      budgetRef,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens,
      reservedTokens,
      bound: {
        source: 'validated-hard-model-limits',
        provenance: 'seed:rb',
        contextWindow: 200_000,
        maxOutputTokens: 65_536,
        requestAmount: reservedTokens,
      },
      ...(settledTokens !== undefined ? { settledTokens } : {}),
    },
  });

export function seedAttempts(
  dbPath: string,
  rows: ReadonlyArray<{
    attemptId: string;
    conversationId: string;
    taskId: string;
    status: string;
    outcomeJson: string;
  }>,
): void {
  mutateDb(dbPath, (db) => {
    const stmt = db.prepare(
      `INSERT INTO closure_pi_attempts
       (attempt_id, conversation_id, task_id, phase, model_provider, model_id, status, admitted_at_ms, outcome_json)
       VALUES (?, ?, ?, 'generation', 'seed-provider', 'seed-model', ?, ?, ?)`,
    );
    for (const r of rows) {
      stmt.run(r.attemptId, r.conversationId, r.taskId, r.status, 1_700_000_000_000, r.outcomeJson);
    }
  });
}

export type GateMode = 'abort-respecting' | 'late-delivery';
export interface GateHandle {
  readonly entered: Promise<void>;
  release(): void;
}

export class GatedDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: Array<() => Promise<TextGenerationResponse>> = [];
  private readonly gates = new Map<
    string,
    { entered: () => void; gate: Promise<void>; late: TextGenerationResponse; mode: GateMode }
  >();

  reply(
    text: string,
    usage: { promptTokens: number; completionTokens: number; totalTokens: number },
  ): void {
    this.responders.push(async () => ({
      model: RB_MODEL_ID,
      text,
      finishReason: 'stop',
      usage: { ...usage },
    }));
  }

  gateMarker(
    marker: string,
    late: TextGenerationResponse,
    mode: GateMode = 'abort-respecting',
  ): GateHandle {
    let resolveEntered!: () => void;
    let releaseGate!: () => void;
    const entered = new Promise<void>((r) => {
      resolveEntered = r;
    });
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    this.gates.set(marker, { entered: resolveEntered, gate, late, mode });
    return { entered, release: () => releaseGate() };
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    let lastUser = '';
    for (const m of call.payload.request.messages) {
      if (m.role === 'user' && typeof m.content === 'string') lastUser = m.content;
    }
    const marker = [...this.gates.keys()].find((k) => lastUser.includes(k));
    this.calls.push(call);
    if (marker !== undefined) {
      const g = this.gates.get(marker)!;
      g.entered();
      if (g.mode === 'late-delivery') {
        await g.gate;
        return g.late;
      }
      await new Promise<void>((resolve, reject) => {
        const abortErr = () =>
          Object.assign(new Error('in-flight aborted'), { name: 'AbortError' });
        if (call.signal?.aborted) return reject(abortErr());
        const onAbort = () => reject(abortErr());
        call.signal?.addEventListener('abort', onAbort, { once: true });
        g.gate.then(() => {
          call.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, reject);
      });
      return g.late;
    }
    const next = this.responders.shift();
    if (!next) throw new Error(`gen-cancel fixture: unexpected dispatch #${this.calls.length}`);
    return next();
  };
}
