import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import '../../main/ipc/modelGatewayIpc';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect } from 'vitest';
import type {
  PiAttemptRunBudgetResolution,
  PiInvocationCarrier,
  PiNativeOneShotInput,
  PiNativeToolExecute,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import {
  BetterSqliteAdapter,
  ModelAdmissionDeniedError,
  PiGatewayServices,
  applyClosurePiHostSchema,
} from '../../main/runtime/piDurable';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type {
  ClosureDialogueHost,
  ClosureDialogueHostOptions,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { finiteHttpModelResolver } from './finiteModelResolver';

export const RB_KEY_ID = 'rb-fixture-key';
export const RB_MODEL_ID = 'rb-fixture-model';
export const RB_SOURCE = 'rb-fixture-source';
export const RB_USAGE = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
export const RB_HARD_LIMITS = {
  contextWindow: 200_000,
  maxOutputTokens: 65_536,
  provenance: 'ordinary-responder:rb-fixture',
  version: 1 as const,
};
export const RB_REQUEST_NO_CAP = 200_000 + 65_536;
export const RB_PROBE_ACTOR = 'rb-probe-actor';
export const RB_PROBE_PROJECT = 'rb-probe-project';
export const RB_PROBE_PROVIDER = 'rb-probe-provider';
export const RB_PROBE_MODEL = 'rb-probe-model';

export const noTool: PiNativeToolExecute = async () => {
  throw new Error('runBudget fixture: tool execution unreachable (tools is always [])');
};

export type AttemptRow = {
  attempt_id: string;
  task_id: string;
  phase?: string;
  model_provider?: string;
  model_id?: string;
  carrier_attempt?: number | null;
  status: string;
  outcome_json: string | null;
  denial_reason: string | null;
};

export type ProbeOutcome = { ok: true; attemptId: string } | { ok: false; denialReason: string };

export type AdmissionSeam = (
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
) => PiAttemptRunBudgetResolution;

export class ScriptedDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: Array<
    (call: GatewayDispatchCall) => Promise<TextGenerationResponse>
  > = [];

  reply(
    text: string,
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number },
  ): void {
    this.responders.push(async () => ({
      model: RB_MODEL_ID,
      text,
      finishReason: 'stop' as const,
      ...(usage !== undefined ? { usage: { ...usage } } : {}),
    }));
  }

  fail(message: string): void {
    this.responders.push(async () => {
      throw new Error(message);
    });
  }

  failRetryable(): void {
    this.responders.push(async () => {
      throw new Error('rb fixture: deliberate retryable provider failure (503 service overloaded)');
    });
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(`rb fixture: unexpected physical dispatch #${this.calls.length}`);
    }
    return responder(call);
  };
}

export class BudgetFixtureTracker {
  private readonly hosts: ClosureDialogueHost[] = [];
  private readonly closers: Array<() => Promise<void>> = [];

  trackHost(host: ClosureDialogueHost): ClosureDialogueHost {
    this.hosts.push(host);
    return host;
  }

  trackCloser(close: () => Promise<void>): void {
    this.closers.push(close);
  }

  async closeHost(host: ClosureDialogueHost): Promise<void> {
    const idx = this.hosts.indexOf(host);
    if (idx >= 0) this.hosts.splice(idx, 1);
    await host.close();
  }

  async cleanup(): Promise<void> {
    while (this.closers.length > 0) {
      const close = this.closers.pop();
      if (close !== undefined) await close();
    }
    while (this.hosts.length > 0) {
      const host = this.hosts.pop();
      if (host !== undefined) await host.close();
    }
  }
}

export async function openBudgetHost(
  tracker: BudgetFixtureTracker,
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  opts: {
    runBudgetPlans?: ClosureDialogueHostOptions['runBudgetPlans'];
    hardLimits?: boolean;
  } = {},
): Promise<ClosureDialogueHost> {
  mkdirSync(projectPath, { recursive: true });
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  if (opts.hardLimits ?? true) {
    gateway.setModelHardLimits(RB_KEY_ID, RB_MODEL_ID, RB_HARD_LIMITS);
  }
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: RB_KEY_ID, modelId: RB_MODEL_ID }]),
    projectPath,
    gateway,
    ...(opts.runBudgetPlans !== undefined ? { runBudgetPlans: opts.runBudgetPlans } : {}),
  });
  return tracker.trackHost(host);
}

export function writePlansRaw(projectPath: string, text: string): void {
  const dir = path.join(projectPath, '.closure');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'run-budget-plans.json'), text, 'utf-8');
}

export function writePlans(
  projectPath: string,
  plans: Record<string, { ceilingTokens: number }>,
): void {
  writePlansRaw(projectPath, JSON.stringify({ schema: 1, plans }));
}

export function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  overrides: Partial<PiNativeTurnInput> = {},
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: [],
    modelRef: { keyId: RB_KEY_ID, modelId: RB_MODEL_ID },
    permissionMode: 'default',
    abort: new AbortController().signal,
    onEvent: () => undefined,
    ...overrides,
  };
}

export function oneShotInput(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: RB_SOURCE,
    invocationKey: 'rb-default-key',
    attempt: 1,
    systemPrompt: 'runBudget fixture system prompt',
    userContent,
    modelRef: { keyId: RB_KEY_ID, modelId: RB_MODEL_ID },
    ...overrides,
  };
}

export function dbPathOf(projectPath: string): string {
  return path.join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
}

export function readRows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath, { timeout: 10_000 });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

export function readCount(dbPath: string, sql: string, ...params: unknown[]): number {
  const db = new Database(dbPath, { timeout: 10_000 });
  try {
    const row = db.prepare(sql).get(...params) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  } finally {
    db.close();
  }
}

export function mutateDb(dbPath: string, fn: (db: InstanceType<typeof Database>) => void): void {
  const db = new Database(dbPath, { timeout: 10_000 });
  try {
    db.transaction(() => fn(db))();
  } finally {
    db.close();
  }
}

export function readMappedCid(
  dbPath: string,
  projectPath: string,
  kind: 'session' | 'oneshot',
  businessId: string,
): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?`,
    projectPath,
    kind,
    businessId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

export function readAttempts(dbPath: string, conversationId: string): AttemptRow[] {
  return readRows<AttemptRow>(
    dbPath,
    `SELECT attempt_id, task_id, phase, model_provider, model_id, carrier_attempt, status, outcome_json, denial_reason
     FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid`,
    conversationId,
  );
}

export function readBindingText(dbPath: string, conversationId: string, requestId: string): string {
  const rows = readRows<{ binding_json: string }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?`,
    conversationId,
    requestId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.binding_json;
}

export function holdOf(row: { outcome_json: string | null }): Record<string, unknown> | undefined {
  if (row.outcome_json === null) return undefined;
  return (JSON.parse(row.outcome_json) as { runBudget?: Record<string, unknown> }).runBudget;
}

export function attemptHoldRef(dbPath: string, attemptId: string): string | undefined {
  const rows = readRows<{ outcome_json: string | null }>(
    dbPath,
    'SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
    attemptId,
  );
  const ref = rows[0] === undefined ? undefined : holdOf(rows[0])?.budgetRef;
  return typeof ref === 'string' ? ref : undefined;
}

export function domainAttemptCount(dbPath: string, budgetRef: string): number {
  return readCount(
    dbPath,
    `SELECT COUNT(*) AS n FROM closure_pi_attempts
     WHERE outcome_json IS NOT NULL AND json_valid(outcome_json)
       AND json_extract(outcome_json, '$.runBudget.budgetRef') = ?`,
    budgetRef,
  );
}

export function bindingCount(dbPath: string, conversationId: string): number {
  return readCount(
    dbPath,
    'SELECT COUNT(*) AS n FROM closure_pi_bindings WHERE conversation_id = ?',
    conversationId,
  );
}

export async function pollUntil<T>(
  read: () => T,
  ok: (value: T) => boolean,
  label: string,
  ms = 10_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() >= deadline) throw new Error(`rb fixture: ${label} did not converge in ${ms}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function prepareFixtureDb(dbPath: string): Promise<void> {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 10_000 });
  try {
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
  } finally {
    await adapter.close();
  }
}

export function openAdmissionProbe(
  tracker: BudgetFixtureTracker,
  dbPath: string,
  conversationId: string,
  seam?: AdmissionSeam,
  withHardLimits = true,
): { attempt: (carrier: PiInvocationCarrier) => ProbeOutcome; services: PiGatewayServices } {
  const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 10_000 });
  tracker.trackCloser(async () => {
    await adapter.close();
  });
  const services = new PiGatewayServices(adapter, {
    actor: RB_PROBE_ACTOR,
    ...(seam !== undefined ? { attemptRunBudget: seam } : {}),
  });
  services.authority.setAuthority({
    scope: 'conversation',
    scopeId: conversationId,
    actor: RB_PROBE_ACTOR,
    projectPath: RB_PROBE_PROJECT,
  });
  return {
    services,
    attempt: (carrier) => {
      try {
        const admission = services.beginModelAttempt({
          ...carrier,
          ...(withHardLimits && carrier.modelHardLimits === undefined
            ? { modelHardLimits: { ...RB_HARD_LIMITS } }
            : {}),
        });
        return { ok: true, attemptId: admission.attemptId };
      } catch (error) {
        if (error instanceof ModelAdmissionDeniedError) {
          return { ok: false, denialReason: error.denialReason };
        }
        throw error;
      }
    },
  };
}

export function rmBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows concurrency EPERM: best-effort cleanup
  }
}

export async function driveCompletedTurn(
  host: ClosureDialogueHost,
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  runPlan?: { planId: string },
): Promise<void> {
  const turn = await host.ports.runNativeTurn(
    turnInput(projectPath, sessionId, requestId, userContent, runPlan ? { runPlan } : {}),
    noTool,
  );
  if (turn.status !== 'completed') {
    const detail = turn.status === 'error' ? `: ${turn.error}` : '';
    throw new Error(
      `rb fixture: turn ${requestId} expected completed, got ${turn.status}${detail}`,
    );
  }
}
