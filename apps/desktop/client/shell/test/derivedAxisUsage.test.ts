import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import type { WorkbenchSourceUpdatePrepareInput } from '../../../../../packages/shared-contracts/src/contracts/workbench-source-update';

const state = vi.hoisted(() => ({
  home: '',
  calls: 0,
  unknownUsage: false,
  recipeDrift: false,
  afterPromptRead: undefined as ((role: string) => void) | undefined,
}));
vi.mock('node:os', async (original) => {
  const module = await original<typeof import('node:os')>();
  const homedir = () =>
    state.home || process.env.HOME || process.env.USERPROFILE || module.homedir();
  return { ...module, homedir, default: { ...module, homedir } };
});
vi.mock('electron', () => ({
  app: {
    getPath: () => state.home || process.env.APPDATA || process.env.TEMP || '',
    isPackaged: false,
  },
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
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => ({
    keyId: 'owned',
    modelId: 'bounded',
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('no network provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('no network provider');
  },
}));
vi.mock('@closure/desktop-agent', async (original) => {
  const module = await original<typeof import('@closure/desktop-agent')>();
  return {
    ...module,
    loadAgentPrompt: async (role: string) => {
      const prompt = await module.loadAgentPrompt(role);
      state.afterPromptRead?.(role);
      return state.recipeDrift
        ? { ...prompt, system: `${prompt.system}\nChanged effective recipe.` }
        : prompt;
    },
  };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import '../main/ipc/toolHandlers/worldStateHandlers';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  readDerivedAxisUsage,
  type DerivedAxisUsageNativePorts,
} from '../main/db/derivedAxisUsage';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeSourceUpdateAction } from '../main/runtime/piDurable/sourceUpdateActions';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { rmBestEffort } from './rmBestEffort';

const hosts: ClosureDialogueHost[] = [];
let allowed: string | undefined;
function withoutBudgetUnits<
  T extends {
    budgetUnits?: unknown;
    byCallKey: readonly { budgetUnits?: unknown; attempts: readonly { budgetUnits?: unknown }[] }[];
  },
>(usage: T) {
  const { budgetUnits: _t, byCallKey, ...rest } = usage;
  return {
    ...rest,
    byCallKey: byCallKey.map(({ budgetUnits: _g, attempts, ...gRest }) => ({
      ...gRest,
      attempts: attempts.map(({ budgetUnits: _a, ...aRest }) => aRest),
    })),
  };
}
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  if (allowed) revokePath(allowed);
  closeDb();
  if (state.home) rmBestEffort(state.home);
  allowed = undefined;
  state.home = '';
  state.calls = 0;
  state.unknownUsage = false;
  state.recipeDrift = false;
  state.afterPromptRead = undefined;
});

async function fixture(stages: WorkbenchSourceUpdatePrepareInput['stages'] = ['world']) {
  state.home = mkdtempSync(path.join(tmpdir(), 'derived-axis-usage-'));
  const root = path.join(state.home, 'work');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  allowPath(root);
  allowed = root;
  const doc = createEmptyProjectDocument('Axis usage');
  doc.novel = {
    chapters: [
      {
        id: 'chapter-1',
        title: 'Chapter',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 'section-1', sort_order: 0, content_file: 'chapters/chapter-1.md' }],
      },
    ],
    story_decisions: [],
  };
  Object.assign(doc, { episode_outlines: [{ id: 'episode-1', title: 'Episode', index: 0 }] });
  writeFileSync(path.join(root, 'chapters/chapter-1.md'), 'Saved exact chapter prose.');
  saveProject(root, doc);
  const project = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      state.calls++;
      return {
        model: 'bounded',
        text: JSON.stringify({ storyTime: 0, title: 'Exact answer', patches: [], subjects: [] }),
        finishReason: 'stop' as const,
        ...(state.unknownUsage
          ? {}
          : { usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 } }),
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'axis-usage-owned',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({ projectPath: root, gateway });
  hosts.push(host);
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId: 'axis-original',
    chapterIds: ['chapter-1'],
    stages,
  };
  await captureNativeSourceUpdateAction(input, () =>
    captureNativeOperation(
      {
        projectPath: root,
        runPlan: { planId: 'axis-plan' },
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
      () => ({ ceilingTokens: 1000000 }),
    ),
  );
  const prepared = await host.ports.prepareNativeSourceUpdate!(input);
  const readInput = {
    projectId: project.projectId,
    operation: prepared.operation,
    chapterId: 'chapter-1',
  };
  const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
  return { root, host, prepared, readInput, action };
}

it('reads five actual settled native axis groups without treating world publication as completed-axis proof', async () => {
  const f = await fixture();
  expect((await f.host.ports.startNativeSourceUpdate!(f.action)).state).toBe('completed');
  const originalUsage = await f.host.ports.readNativeOperationUsage!({
    operation: f.prepared.operation,
  });
  const result = await readDerivedAxisUsage(f.readInput, f.host.ports);
  expect(result.nativeUsage).toEqual(withoutBudgetUnits(originalUsage));
  expect(result.nativeUsage).toMatchObject({ totalTokens: 15, calls: 5, hasUnknown: false });
  expect(result.rows).toHaveLength(5);
  expect(
    result.rows.every((row) => row.accounting === 'settled' && row.qualification === 'current'),
  ).toBe(true);
  const original = await f.host.ports.readNativeSourceUpdateAxisCompletions({
    operation: f.prepared.operation,
    expectedPacketHash: f.prepared.packetHash,
    chapterId: f.readInput.chapterId,
  });
  expect(result.rows.map((row) => row.completedAnswer)).toEqual(original.steps);
  expect(result.gaps).not.toContain('native-completed-axis-proof-unavailable');
  expect(result.sourceQualifications.every((q) => q.status === 'current')).toBe(true);
  expect(result.coverage).toBe('qualified');
  expect(state.calls).toBe(5);
});

it('retains native axis usage when derived world rows are absent', async () => {
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  const originalUsage = await f.host.ports.readNativeOperationUsage!({
    operation: f.prepared.operation,
  });
  getDb()
    .prepare('DELETE FROM closure_world_generation WHERE project_id=?')
    .run(f.readInput.projectId);
  const result = await readDerivedAxisUsage(f.readInput, f.host.ports);
  expect(result.nativeUsage).toEqual(withoutBudgetUnits(originalUsage));
  expect(result.rows).toHaveLength(5);
  const proof = await f.host.ports.readNativeSourceUpdateAxisCompletions({
    operation: f.prepared.operation,
    expectedPacketHash: f.prepared.packetHash,
    chapterId: f.readInput.chapterId,
  });
  expect(
    result.rows.every((row) => row.accounting === 'settled' && row.qualification === 'current'),
  ).toBe(true);
  expect(result.rows.map((row) => row.completedAnswer)).toEqual(proof.steps);
  expect(result.coverage).toBe('qualified');
  expect(state.calls).toBe(5);
});

it('classifies a failed second native head read without falsely marking unchanged source stale', async () => {
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  let reads = 0;
  const result = await readDerivedAxisUsage(f.readInput, {
    ...f.host.ports,
    readNativeSourceUpdate: async (input) => {
      if (++reads === 2) throw new Error('TEST second native head unavailable');
      return f.host.ports.readNativeSourceUpdate!(input);
    },
  });
  expect(result.gaps).toContain('native-read-unavailable');
  expect(result.gaps).not.toContain('source-not-current');
  expect(result.rows.every((row) => row.qualification === 'unverified')).toBe(true);
  expect(result.nativeUsage).toMatchObject({ calls: 5, totalTokens: 15 });
  expect(state.calls).toBe(5);
});

it('classifies an unavailable second effective recipe without inventing source staleness', async () => {
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  let reads = 0;
  state.afterPromptRead = () => {
    if (++reads === 6) throw new Error('TEST second recipe unavailable');
  };
  const result = await readDerivedAxisUsage(f.readInput, f.host.ports);
  expect(result.gaps).toContain('recipe-unavailable');
  expect(result.gaps).not.toContain('source-not-current');
  expect(result.rows.every((row) => row.qualification === 'unverified')).toBe(true);
  expect(result.nativeUsage).toMatchObject({ calls: 5, totalTokens: 15 });
  expect(state.calls).toBe(5);
});

it('does not promote a real answer when an intermediary drops the original native final assertion', async () => {
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  const result = await readDerivedAxisUsage(f.readInput, {
    ...f.host.ports,
    readNativeSourceUpdateAxisCompletions: (input) =>
      f.host.ports.readNativeSourceUpdateAxisCompletions(input),
  });
  expect(result.gaps).toContain('native-completed-axis-proof-mismatch');
  expect(result.rows.every((row) => row.qualification !== 'current')).toBe(true);
  expect(result.nativeUsage).toMatchObject({ calls: 5, totalTokens: 15 });
  expect(state.calls).toBe(5);
});

it('marks changed actual chapter sources stale while preserving original native charges', async () => {
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  const originalUsage = await f.host.ports.readNativeOperationUsage!({
    operation: f.prepared.operation,
  });
  writeFileSync(path.join(f.root, 'chapters/chapter-1.md'), 'Different current chapter prose.');
  const result = await readDerivedAxisUsage(f.readInput, f.host.ports);
  expect(result.gaps).toContain('source-not-current');
  expect(result.rows.every((row) => row.qualification === 'stale')).toBe(true);
  expect(result.nativeUsage).toEqual(withoutBudgetUnits(originalUsage));
  expect(state.calls).toBe(5);
});

it('preserves unknown native usage and held amounts without inventing a successful zero-token axis', async () => {
  state.unknownUsage = true;
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  const originalUsage = await f.host.ports.readNativeOperationUsage!({
    operation: f.prepared.operation,
  });
  const result = await readDerivedAxisUsage(f.readInput, f.host.ports);
  expect(result.nativeUsage).toEqual(withoutBudgetUnits(originalUsage));
  expect(result.nativeUsage?.hasUnknown).toBe(true);
  expect(result.nativeUsage!.heldTokens).toBe(0);
  expect(result.rows.some((row) => row.accounting === 'unknown')).toBe(true);
  expect(result.rows.every((row) => row.qualification !== 'current')).toBe(true);
  expect(
    result
      .nativeUsage!.byCallKey.flatMap((group) => group.attempts)
      .every((attempt) => attempt.tokens === undefined),
  ).toBe(true);
});

it('reports a cancelled original without promoting missing axis attempts to current', async () => {
  const f = await fixture();
  await f.host.ports.cancelNativeSourceUpdate!(f.action);
  const result = await readDerivedAxisUsage(f.readInput, f.host.ports);
  expect(result.gaps).toContain('operation-cancelled');
  expect(
    result.rows.every(
      (row) => row.qualification === 'cancelled' && row.accounting === 'not-recorded',
    ),
  ).toBe(true);
  expect(state.calls).toBe(0);
});

it('keeps deterministic native source actions outside axis usage and makes no accounting call', async () => {
  const f = await fixture(['index']);
  const accounting = vi.fn(f.host.ports.readNativeOperationUsage!);
  const result = await readDerivedAxisUsage(f.readInput, {
    ...f.host.ports,
    readNativeOperationUsage: accounting,
  });
  expect(result.coverage).toBe('no-axis-steps');
  expect(result.rows).toEqual([]);
  expect(result.nativeUsage).toBeUndefined();
  expect(accounting).not.toHaveBeenCalled();
  expect(state.calls).toBe(0);
});

it('rejects a foreign registry identity before reading native facts', async () => {
  const f = await fixture();
  const read = vi.fn(f.host.ports.readNativeSourceUpdate!);
  await expect(
    readDerivedAxisUsage(
      { ...f.readInput, projectId: '99999' },
      { ...f.host.ports, readNativeSourceUpdate: read },
    ),
  ).rejects.toThrow('axis-usage-work-mismatch');
  expect(read).not.toHaveBeenCalled();
  expect(state.calls).toBe(0);
});

it('marks effective extraction recipe drift stale without changing native usage', async () => {
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  const originalUsage = await f.host.ports.readNativeOperationUsage!({
    operation: f.prepared.operation,
  });
  state.recipeDrift = true;
  const result = await readDerivedAxisUsage(f.readInput, f.host.ports);
  expect(result.gaps).toContain('recipe-not-current');
  expect(result.rows.every((row) => row.qualification === 'stale')).toBe(true);
  expect(result.nativeUsage).toEqual(withoutBudgetUnits(originalUsage));
  expect(state.calls).toBe(5);
});

it('refuses a changed native action head during usage assembly', async () => {
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  let reads = 0;
  const ports: DerivedAxisUsageNativePorts = {
    ...f.host.ports,
    readNativeOperationUsage: async (input) => {
      const actual = await f.host.ports.readNativeOperationUsage!(input);
      if (++reads === 1) await f.host.ports.cancelNativeSourceUpdate!(f.action);
      return actual;
    },
  };
  const result = await readDerivedAxisUsage(f.readInput, ports);
  expect(result.gaps).toContain('native-facts-changed');
  expect(result.rows.every((row) => row.qualification !== 'current')).toBe(true);
  expect(result.nativeUsage?.totalTokens).toBe(15);
  expect(state.calls).toBe(5);
});

it('keeps raw partial and late native accounting when completion qualification rejects', async () => {
  const f = await fixture();
  await f.host.ports.startNativeSourceUpdate!(f.action);
  const file = new Database(path.join(f.root, '.closure/runtime/pi-durable.sqlite'));
  try {
    const attempt = file
      .prepare('SELECT attempt_id,outcome_json FROM closure_pi_attempts LIMIT 1')
      .get() as { attempt_id: string; outcome_json: string };
    const outcome = JSON.parse(attempt.outcome_json);
    outcome.reason = 'usage-unknown:late';
    file
      .prepare("UPDATE closure_pi_attempts SET status='unknown',outcome_json=? WHERE attempt_id=?")
      .run(JSON.stringify(outcome), attempt.attempt_id);
  } finally {
    file.close();
  }
  const originalUsage = await f.host.ports.readNativeOperationUsage!({
    operation: f.prepared.operation,
  });
  const result = await readDerivedAxisUsage(f.readInput, {
    ...f.host.ports,
    readNativeSourceUpdateAxisCompletions: async () => {
      throw new Error('native-source-update-step-usage-unsettled');
    },
  });
  expect(result.nativeUsage).toEqual(withoutBudgetUnits(originalUsage));
  expect(result.nativeUsage?.hasUnknown).toBe(true);
  expect(result.gaps).toContain('native-completed-axis-proof-rejected');
  expect(result.rows.every((row) => row.qualification !== 'current')).toBe(true);
  expect(state.calls).toBe(5);
});

it('D4 rejects identical-byte physical chapter replacement in the final async window without discarding native usage', async () => {
  const f = await fixture();
  expect((await f.host.ports.startNativeSourceUpdate!(f.action)).state).toBe('completed');
  const originalUsage = await f.host.ports.readNativeOperationUsage!({
    operation: f.prepared.operation,
  });
  const chapterFile = path.join(f.root, 'chapters/chapter-1.md');
  const before = readNativeConsumedFile(chapterFile, f.root);
  expect(before.bytes).not.toBeNull();
  expect(before.source.fingerprint).not.toBeNull();
  let accountingReads = 0;
  let finalPromptReads = 0;
  let replacement: ReturnType<typeof readNativeConsumedFile> | undefined;
  const ports: DerivedAxisUsageNativePorts = {
    ...f.host.ports,
    readNativeOperationUsage: async (input) => {
      const actual = await f.host.ports.readNativeOperationUsage!(input);
      if (++accountingReads === 2) {
        // The real final accounting read follows the completion-seam position.
        // Replace only on the last prompt of the final awaited recipe pass.
        state.afterPromptRead = (role) => {
          finalPromptReads++;
          if (role !== 'event-extractor-factional') return;
          state.afterPromptRead = undefined;
          // Keep the old file alive so its identity cannot be reused for the new
          // path entry. Only the synthetic fixture's chapter is replaced.
          renameSync(chapterFile, path.join(f.root, 'chapters/.axis-d4-original'));
          writeFileSync(chapterFile, before.bytes!);
          replacement = readNativeConsumedFile(chapterFile, f.root);
        };
      }
      return actual;
    },
  };
  const result = await readDerivedAxisUsage(f.readInput, ports);
  expect(accountingReads).toBe(2);
  expect(finalPromptReads).toBe(5);
  expect(replacement).toBeDefined();
  expect(replacement!.bytes).toEqual(before.bytes);
  expect(replacement!.source.sha256).toBe(before.source.sha256);
  expect(replacement!.source.fingerprint!.ino).not.toBe(before.source.fingerprint!.ino);
  // The hash-based qualifications remain current; the physical witness must
  // independently add this refusal. No positive completion proof is mocked.
  expect(result.sourceQualifications.every((q) => q.status === 'current')).toBe(true);
  expect(result.gaps).toContain('source-not-current');
  expect(result.rows).toHaveLength(5);
  expect(
    result.rows.every((row) => row.qualification === 'stale' && row.accounting === 'settled'),
  ).toBe(true);
  expect(result.nativeUsage).toEqual(withoutBudgetUnits(originalUsage));
  expect(state.calls).toBe(5);
  expect(result.gaps).not.toContain('native-completed-axis-proof-unavailable');
  expect(result.gaps).toContain('native-completed-axis-proof-rejected');
  expect(result.coverage).toBe('incomplete');
});

it('BUG-P0-10b settles retired cli-observed attempts cleanly while failing closed on violated or HTTP-unknown attempts', async () => {
  const f = await fixture();
  expect((await f.host.ports.startNativeSourceUpdate!(f.action)).state).toBe('completed');
  const baseUsage = await f.host.ports.readNativeOperationUsage!({
    operation: f.prepared.operation,
  });

  const makeCliUsage = (
    override?: (
      a: (typeof baseUsage.byCallKey)[number]['attempts'][number],
    ) => (typeof baseUsage.byCallKey)[number]['attempts'][number],
  ) => ({
    ...baseUsage,
    hasUnknown: true,
    estimated: true,
    byCallKey: baseUsage.byCallKey.map((group) => ({
      ...group,
      hasUnknown: true,
      attempts: group.attempts.map((a) => {
        const { tokens: _t, ...rest } = a;
        const cliAttempt = {
          ...rest,
          status: 'unknown',
          budgetMode: 'cli-observed' as const,
          cliObservedRetired: true as const,
          observedTokens: 420,
          heldTokens: 0,
        };
        return override ? override(cliAttempt) : cliAttempt;
      }),
    })),
  });

  const assertFailClosed = async (
    override: (
      a: (typeof baseUsage.byCallKey)[number]['attempts'][number],
    ) => (typeof baseUsage.byCallKey)[number]['attempts'][number],
  ) => {
    const res = await readDerivedAxisUsage(f.readInput, {
      ...f.host.ports,
      readNativeOperationUsage: async () => makeCliUsage(override),
      readNativeSourceUpdateAxisCompletions: undefined,
    });
    expect(res.coverage).toBe('incomplete');
    expect(
      res.rows.every(
        (r) =>
          r.accounting === 'unknown' &&
          r.qualification === 'partial' &&
          r.gaps.includes('axis-usage-unsettled'),
      ),
    ).toBe(true);
  };

  // 1. Retired cli-observed (cliObservedRetired: true, observedTokens >= 0, heldTokens === 0, no violation) -> settled & qualified
  const cliRetired = await readDerivedAxisUsage(f.readInput, {
    ...f.host.ports,
    readNativeOperationUsage: async () => makeCliUsage(),
    readNativeSourceUpdateAxisCompletions: async (input, captureFinalRead) =>
      f.host.ports.readNativeSourceUpdateAxisCompletions!(input, (assertCur) =>
        captureFinalRead?.(assertCur, makeCliUsage()),
      ),
  });
  expect(cliRetired.coverage).toBe('qualified');
  expect(cliRetired.gaps).not.toContain('axis-usage-unsettled');
  expect(
    cliRetired.rows.every((r) => r.accounting === 'settled' && r.qualification === 'current'),
  ).toBe(true);

  // 2. Crashed/unretired cli-observed (no cliObservedRetired proof, observedTokens: 0) -> fail-closed
  await assertFailClosed(({ cliObservedRetired: _r, ...rest }) => ({ ...rest, observedTokens: 0 }));

  // 3. Violated cli-observed attempt -> fail-closed
  await assertFailClosed((a) => ({ ...a, violation: { kind: 'ceiling' } }));

  // 4. HTTP-unknown (no budgetMode: 'cli-observed') -> fail-closed
  await assertFailClosed(({ budgetMode: _bm, cliObservedRetired: _r, ...rest }) => rest);
});
