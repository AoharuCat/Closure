import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generate, type SessionMessage } from '@closure/desktop-agent';
import { ProtocolTimeoutError } from '@closure/model-protocols';
import {
  PI_NATIVE_IMAGE_REFERENCE_MIME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type {
  ModelConfig,
  PiNativeOneShotInput,
  ResolvedModel,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';

const { physical, readConfig, prepareImage } = vi.hoisted(() => ({
  physical: vi.fn(),
  readConfig: vi.fn(),
  prepareImage: vi.fn(),
}));
// Dedicated sign-in registration has its own lifecycle/owner integration tests.
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => process.env.APPDATA },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('@closure/shell-core/config/modelConfigReaders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/config/modelConfigReaders')>()),
  readModelConfigFromDisk: readConfig,
}));
vi.mock('@closure/media-research/research/visionAnalysis', async (original) => ({
  ...(await original<typeof import('@closure/media-research/research/visionAnalysis')>()),
  prepareVisionImage: prepareImage,
}));
// Inject the current Pi physical carrier; the retired protocol facade is not the HTTP executor.
vi.mock('@closure/pi-runtime-host/runtime/piDurable/piTextCarrier', async (original) => ({
  ...(await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/piTextCarrier')>()),
  generatePiTextAttempt: physical,
}));
// The registered attachment, real gateway fallback loop, host and SQLite admission remain installed.
vi.mock('@closure/model-protocols', async (original) => ({
  ...(await original<typeof import('@closure/model-protocols')>()),
  generateText: physical,
  generateTextStream: physical,
}));

import { getAgentRuntime } from '../main/ipc/agentIpc/runLeaseRegistry';
import { registerAgentIpc } from '../main/ipc/agentIpc';
import {
  __clearImageRelayCacheForTest,
  __getAgentImagePartsCoreForTest,
  installAgentImagePartsCore,
} from '../main/ipc/agentImageParts';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  closeDialogueHostsForProject,
  nativeDialoguePorts,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { closeDb as closeSessionDb } from '../../../agent/src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';

const root = mkdtempSync(join(tmpdir(), 'native-image-relay-controls-'));
const keyId = 'offline-image-key';
const capable = { keyId, modelId: 'gpt-4o-mini' };
const textOnly = { keyId, modelId: 'offline-text' };
const relay = { keyId, modelId: 'gpt-4o' };
type Hold = {
  budgetRef: string;
  ceilingTokens: number;
  reservedTokens: number;
  settledTokens?: number;
};
type Attempt = { status: string; model_id: string; outcome_json: string };
type Fixture = {
  project: string;
  sessionId: string;
  bytes: Buffer;
  hash: string;
  budgetRef: string;
};
const fixtures: Fixture[] = [];
let serial = 0;
let active: Fixture | undefined;
const config = (): ModelConfig => ({
  keys: [
    {
      id: keyId,
      name: 'Offline scripted',
      protocol: 'openai-compatible',
      baseUrl: 'https://offline.invalid/v1',
      apiKey: 'fixture-only',
      models: [capable, textOnly, relay].map((ref) => ({
        id: ref.modelId,
        alias: ref.modelId,
        capability: 'text',
        enabled: true,
        ...(ref.modelId === textOnly.modelId ? { defaults: { vision: false } } : {}),
      })),
    },
  ],
  visionModel: relay,
});
function attempts(f: Fixture): Attempt[] {
  const db = new Database(
    join(f.project, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    { readonly: true },
  );
  try {
    return db
      .prepare('SELECT status, model_id, outcome_json FROM closure_pi_attempts ORDER BY rowid')
      .all() as Attempt[];
  } finally {
    db.close();
  }
}
const hold = (row: Attempt): Hold | undefined =>
  (JSON.parse(row.outcome_json) as { runBudget?: Hold } | null)?.runBudget;
function assertAdmittedPhysical(resolved: ResolvedModel): void {
  if (!active) throw new Error('physical transport has no owned fixture');
  const rows = attempts(active).filter(
    (row) => hold(row)?.settledTokens === undefined && hold(row) !== undefined,
  );
  // A relay must have its own hold before physical I/O; the outer generation's hold cannot pay for it.
  const row =
    resolved.modelId === relay.modelId
      ? rows.find((r) => r.model_id === relay.modelId)
      : rows.at(-1);
  expect(row, 'physical effect requires a current native hold').toBeDefined();
  expect(hold(row!)).toMatchObject({ budgetRef: active.budgetRef, reservedTokens: 1000 });
}
const reply = (resolved: ResolvedModel, totalTokens = 7): TextGenerationResponse => ({
  model: resolved.modelId,
  text: resolved.modelId === relay.modelId ? 'scripted picture description' : 'scripted answer',
  usage: { promptTokens: totalTokens - 1, completionTokens: 1, totalTokens },
});
async function fixture(ceilingTokens = 10_000, relayBound = true): Promise<Fixture> {
  const project = join(root, `project-${++serial}`);
  mkdirSync(join(project, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  allowPath(project);
  saveProject(project, createEmptyProjectDocument('Image relay fixture ' + serial, 'novel'));
  ensureProject({
    name: 'Image relay fixture ' + serial,
    type: 'novel',
    localFingerprint: project,
    path: project,
  });
  const bounds = Object.fromEntries(
    [capable, textOnly, ...(relayBound ? [relay] : [])].map((ref) => [
      ref.modelId,
      {
        contextWindow: 500,
        maxOutputTokens: 500,
        provenance: 'scripted-physical-responder',
        version: 1,
      },
    ]),
  );
  writeFileSync(
    join(project, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({ schemaVersion: 1, models: { [keyId]: { models: bounds } } }),
  );
  writeFileSync(
    join(project, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
    JSON.stringify({ schema: 1, plans: { original: { ceilingTokens } } }),
  );
  const bytes = Buffer.from(`scripted-image-${serial}`);
  writeFileSync(join(project, 'image.png'), bytes);
  const sessionId = getAgentRuntime().createSession({
    agentName: 'sister',
    projectPath: project,
    mode: 'suggest',
  }).id;
  const f = {
    project,
    sessionId,
    bytes,
    hash: createHash('sha256').update(bytes).digest('hex'),
    budgetRef: '',
  };
  fixtures.push(f);
  physical.mockImplementation(async (resolved: ResolvedModel) => reply(resolved, 2));
  const parent = await nativeDialoguePorts.runNativeTurn(
    {
      sessionId,
      projectPath: project,
      userContent: 'original',
      requestId: 'original',
      modelRef: capable,
      tools: [],
      permissionMode: 'suggest',
      runPlan: { planId: 'original' },
      abort: new AbortController().signal,
      onEvent: () => {},
    },
    async () => {
      throw new Error('unexpected tool');
    },
  );
  expect(parent.status, JSON.stringify(parent)).toBe('completed');
  f.budgetRef = hold(attempts(f)[0]!)!.budgetRef;
  active = f;
  physical.mockReset().mockImplementation(async (resolved: ResolvedModel) => {
    assertAdmittedPhysical(resolved);
    return reply(resolved);
  });
  return f;
}
function shot(f: Fixture, suffix: string, changes: Partial<PiNativeOneShotInput> = {}) {
  return nativeDialoguePorts.runNativeOneShot({
    projectPath: f.project,
    source: 'image-controls',
    invocationKey: suffix,
    attempt: 1,
    modelRef: textOnly,
    userContent: [
      { type: 'image-reference', path: 'image.png', sha256: f.hash, expectedBytes: f.bytes.length },
    ],
    generation: { responseMode: 'json' },
    origin: { sessionId: f.sessionId, lane: 'background', requireNativeParent: true },
    ...changes,
  });
}
beforeAll(() => {
  vi.stubEnv('ORISON_PI_DIALOGUE', undefined);
  registerAgentIpc(() => null);
});
beforeEach(() => {
  active = undefined;
  readConfig.mockImplementation(config);
  prepareImage.mockReset().mockImplementation((b64: string) => ({
    ok: true,
    buffer: Buffer.from(b64, 'base64'),
    mimeType: 'image/png',
  }));
  __clearImageRelayCacheForTest();
});
afterEach(async () => {
  await Promise.all(fixtures.map((f) => closeDialogueHostsForProject(f.project)));
  for (const f of fixtures) closeSessionDb(f.project);
  active = undefined;
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmBestEffort(root);
});

describe('installed native image reference and independently admitted relay controls', () => {
  it.each(['current', 'history'] as const)(
    'refuses unknown HTTP %s capability without a relay or financial rewrite',
    async (location) => {
      const f = await fixture();
      const original = attempts(f);
      readConfig.mockImplementation(() => {
        const next = config();
        delete next.keys[0].models.find((model) => model.id === textOnly.modelId)!.defaults;
        return next;
      });
      await expect(
        shot(
          f,
          `unknown-${location}`,
          location === 'history'
            ? {
                userContent: 'plain current text',
                history: [
                  {
                    role: 'user',
                    content: [
                      {
                        type: 'image-reference',
                        path: 'image.png',
                        sha256: f.hash,
                        expectedBytes: f.bytes.length,
                      },
                    ],
                  },
                ],
              }
            : {},
        ),
      ).rejects.toThrow('native image: model-vision-unverified');
      expect(physical).not.toHaveBeenCalled();
      expect(prepareImage).not.toHaveBeenCalled();
      const current = attempts(f);
      expect(current.slice(0, original.length)).toEqual(original);
      expect(current).toHaveLength(original.length + 1);
      expect(current.at(-1)).toMatchObject({ status: 'unknown', model_id: textOnly.modelId });
      expect(hold(current.at(-1)!)).toMatchObject({ budgetRef: f.budgetRef, reservedTokens: 1000 });
      expect(hold(current.at(-1)!)).not.toHaveProperty('settledTokens');
    },
  );
  it('accepts a registered agent pointer on a capable target using the trusted project', async () => {
    const f = await fixture();
    const messages: SessionMessage[] = [
      {
        id: 'pointer',
        role: 'user',
        content: 'look',
        createdAt: 1,
        images: [{ name: 'image.png', path: 'image.png', b64hash: f.hash, projectPath: f.project }],
      },
    ];
    const result = await generate(messages, 'system', [], new AbortController().signal, {
      sessionId: f.sessionId,
      modelRef: capable,
    });
    expect(result.content).toBe('scripted answer');
    expect(physical).toHaveBeenCalledOnce();
    expect(physical.mock.calls[0]![1].messages).toContainEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', image: { b64Json: f.bytes.toString('base64'), mimeType: 'image/png' } },
      ],
    });
    expect(attempts(f).at(-1)).toMatchObject({ status: 'settled', model_id: capable.modelId });
    expect(hold(attempts(f).at(-1)!)).toMatchObject({ budgetRef: f.budgetRef, settledTokens: 7 });
  });

  it.each(['missing', 'changed-hash', 'changed-size'] as const)(
    'refuses %s source before provider or relay I/O',
    async (kind) => {
      const f = await fixture();
      const reference = {
        type: 'image-reference' as const,
        path: kind === 'missing' ? 'missing.png' : 'image.png',
        sha256: f.hash,
        expectedBytes: f.bytes.length + (kind === 'changed-size' ? 1 : 0),
      };
      if (kind === 'changed-hash')
        writeFileSync(join(f.project, 'image.png'), Buffer.alloc(f.bytes.length, 1));
      await expect(shot(f, kind, { modelRef: capable, userContent: [reference] })).rejects.toThrow(
        kind === 'missing' ? 'source-unavailable' : 'source-identity-mismatch',
      );
      expect(physical).not.toHaveBeenCalled();
      expect(prepareImage).not.toHaveBeenCalled();
    },
  );

  it.each(['projectPath', 'parentBusinessId', 'origin'] as const)(
    'rejects forged %s in a current reference before physical I/O',
    async (field) => {
      const f = await fixture();
      await expect(
        shot(f, `forge-${field}`, {
          userContent: [
            { type: 'image-reference', path: 'image.png', sha256: f.hash, [field]: 'foreign' },
          ] as never,
        }),
      ).rejects.toThrow('generation-controls-invalid');
      expect(physical).not.toHaveBeenCalled();
    },
  );
  it('rejects the reserved transport MIME in current input before physical I/O', async () => {
    const f = await fixture();
    const envelope = JSON.stringify({
      version: 1,
      projectPath: join(root, 'foreign'),
      parentBusinessId: 'foreign-parent',
      reference: { type: 'image-reference', path: 'image.png', sha256: f.hash },
    });
    await expect(
      shot(f, 'reserved', {
        userContent: [
          { type: 'image', image: { b64Json: envelope, mimeType: PI_NATIVE_IMAGE_REFERENCE_MIME } },
        ],
      }),
    ).rejects.toThrow('generation-controls-invalid');
    expect(physical).not.toHaveBeenCalled();
  });
  it('requires the exact native parent and never creates a standalone paid relay', async () => {
    const f = await fixture();
    await expect(
      shot(f, 'foreign-parent', {
        origin: { sessionId: 'foreign-parent', requireNativeParent: true },
      }),
    ).rejects.toThrow('parent-unassociated');
    expect(physical).not.toHaveBeenCalled();
  });

  it('re-resolves a nonvision fallback through the installed relay with a separate original-domain hold', async () => {
    const f = await fixture();
    physical.mockImplementation(async (resolved: ResolvedModel) => {
      assertAdmittedPhysical(resolved);
      if (resolved.modelId === capable.modelId)
        throw new ProtocolTimeoutError('scripted capable target timeout');
      return reply(resolved);
    });
    const result = await shot(f, 'fallback', { modelRef: capable, fallbacks: [{ ref: textOnly }] });
    expect(result.content).toBe('scripted answer');
    expect(physical.mock.calls.map((call) => call[0].modelId)).toEqual([
      capable.modelId,
      relay.modelId,
      textOnly.modelId,
    ]);
    expect(physical.mock.calls[2]![1].messages).toContainEqual({
      role: 'user',
      content: [{ type: 'text', text: '[图片转述] scripted picture description' }],
    });
    const rows = attempts(f);
    expect(rows.filter((r) => r.model_id === relay.modelId)).toHaveLength(1);
    expect(rows.map(hold).every((h) => h?.budgetRef === f.budgetRef)).toBe(true);
    expect(hold(rows.find((r) => r.model_id === relay.modelId)!)).toMatchObject({
      reservedTokens: 1000,
      settledTokens: 7,
    });
    const db = new Database(
      join(f.project, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      expect(
        db
          .prepare(
            "SELECT parent_business_id FROM closure_pi_session_map WHERE map_kind='oneshot' AND business_id LIKE 'oneshot:vision-relay:%'",
          )
          .get(),
      ).toEqual({ parent_business_id: 'oneshot:image-controls:fallback' });
    } finally {
      db.close();
    }
  });

  it('records observational relay hold on the original domain when ceiling has no explicit multi-unit hard cap', async () => {
    const f = await fixture(1500);
    const result = await shot(f, 'cap');
    expect(result.content).toBe('scripted answer');
    const relayRow = attempts(f).find((r) => r.model_id === relay.modelId)!;
    expect(relayRow.status).toBe('settled');
    expect(hold(relayRow)).toMatchObject({
      budgetRef: f.budgetRef,
      ceilingTokens: 1500,
      reservedTokens: 1000,
      settledTokens: 7,
    });
  });
  it('records explicit request-bound-unavailable observation when relay lacks a configured real bound', async () => {
    const f = await fixture(10_000, false);
    physical.mockReset().mockImplementation(async (resolved: ResolvedModel) => {
      if (resolved.modelId !== relay.modelId) assertAdmittedPhysical(resolved);
      return reply(resolved);
    });
    const result = await shot(f, 'bound');
    expect(result.content).toBe('scripted answer');
    const relayRow = attempts(f).find((r) => r.model_id === relay.modelId)!;
    expect(relayRow.status).toBe('settled');
    expect(hold(relayRow)).toBeUndefined();
    expect(
      (JSON.parse(relayRow.outcome_json) as { runBudgetObservation?: unknown })
        .runBudgetObservation,
    ).toMatchObject({
      budgetRef: f.budgetRef,
      reason: 'request-bound-unavailable',
    });
  });
  it('refuses a missing registered native attachment without using the raw helper', async () => {
    const f = await fixture();
    const installed = __getAgentImagePartsCoreForTest()!;
    installAgentImagePartsCore({ ...installed, nativeRelay: undefined });
    try {
      await expect(shot(f, 'attachment')).rejects.toThrow('attachment-unconfigured');
    } finally {
      installAgentImagePartsCore(installed);
    }
    expect(physical).not.toHaveBeenCalled();
  });

  it('keeps an unknown relay usage hold unsettled across subsequent admissions on the same domain', async () => {
    const f = await fixture(2500);
    physical.mockImplementation(async (resolved: ResolvedModel) => {
      assertAdmittedPhysical(resolved);
      return resolved.modelId === relay.modelId
        ? { model: resolved.modelId, text: 'description with unknown usage' }
        : reply(resolved);
    });
    await shot(f, 'unknown');
    const unknown = attempts(f).find((r) => r.model_id === relay.modelId)!;
    expect(unknown.status).toBe('settled');
    expect(hold(unknown)).toMatchObject({ budgetRef: f.budgetRef, reservedTokens: 1000 });
    expect(hold(unknown)).not.toHaveProperty('settledTokens');
    // Different bytes prevent the content cache from satisfying the later relay without I/O.
    f.bytes = Buffer.from('new-image-after-unknown');
    f.hash = createHash('sha256').update(f.bytes).digest('hex');
    writeFileSync(join(f.project, 'image.png'), f.bytes);
    physical.mockClear();
    const second = await shot(f, 'after-unknown');
    expect(second.content).toBe('scripted answer');
    const relayRows = attempts(f).filter((r) => r.model_id === relay.modelId);
    expect(relayRows).toHaveLength(2);
    expect(hold(relayRows[0]!)).not.toHaveProperty('settledTokens');
    expect(hold(relayRows[1]!)).toMatchObject({ budgetRef: f.budgetRef, reservedTokens: 1000 });
  });
  it.each(['known', 'missing', 'invalid'] as const)(
    'keeps cancelled late %s usage in the original domain without promoting its answer',
    async (usageKind) => {
      const f = await fixture();
      const controller = new AbortController();
      let release!: () => void;
      let relaySignal: AbortSignal | undefined;
      physical.mockImplementation(
        async (
          resolved: ResolvedModel,
          _request: TextGenerationRequest,
          context: { signal: AbortSignal },
        ) => {
          assertAdmittedPhysical(resolved);
          expect(resolved.modelId).toBe(relay.modelId);
          relaySignal = context.signal;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          if (usageKind === 'missing')
            return { model: resolved.modelId, text: 'late answer with missing usage' };
          if (usageKind === 'invalid')
            return {
              model: resolved.modelId,
              text: 'late answer with invalid usage',
              usage: { promptTokens: -2, completionTokens: 1, totalTokens: -1 },
            };
          return reply(resolved, 19);
        },
      );
      const invocationKey = `cancel-late-${usageKind}`;
      const pending = shot(f, invocationKey, { abort: controller.signal });
      const rejection = expect(pending).rejects.toThrow('aborted');
      let before: Hold | undefined;
      try {
        await vi.waitFor(() => expect(relaySignal).toBeDefined(), { timeout: 10_000 });
        before = hold(attempts(f).find((r) => r.model_id === relay.modelId)!);
        controller.abort(new Error('owned test cancellation'));
        await vi.waitFor(() => expect(relaySignal!.aborted).toBe(true), { timeout: 10_000 });
      } finally {
        controller.abort(new Error('owned test cleanup'));
        release?.();
      }
      await rejection;
      const row = attempts(f).find((r) => r.model_id === relay.modelId)!;
      if (process.env.CLOSURE_LOG_DIR)
        writeFileSync(
          join(process.env.CLOSURE_LOG_DIR, `cancel-late-${usageKind}-attempt.json`),
          JSON.stringify({ before, after: row, afterHold: hold(row) }, null, 2),
        );
      expect(hold(row)).toEqual(usageKind === 'known' ? { ...before, settledTokens: 19 } : before);
      if (usageKind !== 'known') expect(hold(row)).not.toHaveProperty('settledTokens');
      // The late physical status is evidence; cancellation must still stop the original logical work.
      physical.mockImplementation(async () => {
        throw new Error('cancelled-work-promoted-to-physical-I/O');
      });
      await expect(shot(f, invocationKey)).rejects.toThrow(/submission-conflict|cancelled|aborted/);
      expect(physical).toHaveBeenCalledOnce();
    },
  );
});
