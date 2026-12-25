import Database from 'better-sqlite3';
import '../../main/ipc/modelGatewayIpc';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  enhancedGenerationConfigSchema,
  episodeOutlinesSchema,
  flatQuoted,
  stringifyFlatYaml,
  worldPatchAxisSchema,
  type Json,
  type TextGenerationResponse,
  type WorldPatchAxis,
} from '@closure/shared-contracts';
import {
  loadAgentPrompt,
  setPromptsBaseDir,
  type EnhancedRequirementIR,
} from '@closure/desktop-agent';
import { setTaskSlotResolver } from '../../../../agent/src/runtime/taskModelRouting';
import { ENHANCED_TVD_BOOT_PROTOCOL } from '../../../../agent/src/runtime/enhancedGeneration/workspace';
import type { WorkbenchSourceUpdatePrepareInput } from '../../../../../../packages/shared-contracts/src/contracts/workbench-source-update';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
const physical = vi.hoisted(() => ({
  home: '',
  decision: undefined as
    | typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
    | undefined,
}));
// Files, configuration, SQLite, native authority, driver, compiler, validators,
// consumer and publication are real. Only Electron's external application shell
// and the final physical decision transport are replaced.
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => physical.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => physical.home || process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp')>();
  return {
    ...actual,
    dispatchNativeDecisionHttp: (...args: Parameters<typeof actual.dispatchNativeDecisionHttp>) => {
      if (!physical.decision) throw new Error('unexpected physical decision I/O');
      return physical.decision(...args);
    },
  };
});

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { readTaskModelSlots } from '@closure/shell-core/config/taskModelSlots';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { latestWorldGeneration } from '../../main/db/worldStateRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeSourceUpdateAction } from '../../main/runtime/piDurable/sourceUpdateActions';
import { readSourceUpdateStageState } from '../../main/runtime/sourceUpdates/sourceUpdateProducer';
import { rmBestEffort } from '../rmBestEffort';

const axes = worldPatchAxisSchema.options;
const models = [
  { keyId: 'TEST-world-original', modelId: 'TEST-world-normal' },
  { keyId: 'TEST-world-low', modelId: 'TEST-world-tagged-low' },
  { keyId: 'TEST-world-unmoderated', modelId: 'TEST-world-tagged-unmoderated' },
];
const judge = { keyId: 'TEST-world-judge', modelId: 'gemini-decision-1' };
const chapter = 'chapter-1',
  episode = 'episode-1';
const prose =
  'Mara entered the tower. Mara learned the gate code. Mara felt relieved. Mara trusted Ivo. Mara joined the Guild.\n';
const facts: Record<WorldPatchAxis, { path: string; value: string; grounding: string }> = {
  physical: { path: '/place', value: 'tower', grounding: 'Mara entered the tower.' },
  cognitive: {
    path: '/knowledge/gate-code',
    value: 'known',
    grounding: 'Mara learned the gate code.',
  },
  emotional: { path: '/mood', value: 'relieved', grounding: 'Mara felt relieved.' },
  relational: { path: '/trust/ivo', value: 'trusted', grounding: 'Mara trusted Ivo.' },
  factional: { path: '/allegiance', value: 'Guild', grounding: 'Mara joined the Guild.' },
};
function extraction(axis: WorldPatchAxis, accepted: boolean, title: string): Record<string, Json> {
  const fact = facts[axis];
  return {
    storyTime: 0,
    title,
    subjects: [{ id: 'mara', type: 'character', name: 'Mara' }],
    patches: [
      {
        subjectId: 'mara',
        path: fact.path,
        op: 'replace',
        value: accepted ? fact.value : 'Unsupported normal claim',
        summary: fact.grounding,
        grounding: fact.grounding,
      },
    ],
  };
}
const finalData = Object.fromEntries(
  axes.map((axis) => [axis, extraction(axis, true, 'Source-grounded changes')]),
) as Record<string, Json>;
function ready(value: unknown): boolean {
  const data = value as
    | Record<WorldPatchAxis, { patches?: { subjectId?: string; path?: string; value?: unknown }[] }>
    | undefined;
  return (
    !!data &&
    axes.every((axis) =>
      data[axis]?.patches?.some(
        (patch) =>
          patch.subjectId === 'mara' &&
          patch.path === facts[axis].path &&
          patch.value === facts[axis].value,
      ),
    )
  );
}

let current: ClosureDialogueHost | undefined, root: string | undefined;
let testFailed = false,
  originalFailure: unknown;
let failureContext: (() => unknown) | undefined;

function writeDiagnostic(file: string, value: unknown): void {
  const seen = new WeakSet<object>();
  writeFileSync(
    file,
    JSON.stringify(
      value,
      (_key, item: unknown) => {
        if (typeof item === 'bigint') return item.toString();
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[Circular]';
          seen.add(item);
          if (item instanceof Error)
            return {
              ...item,
              name: item.name,
              message: item.message,
              stack: item.stack,
              cause: item.cause,
              ...(item instanceof AggregateError ? { errors: item.errors } : {}),
            };
        }
        return item;
      },
      2,
    ),
    'utf8',
  );
}

function retainFailedFixture(
  home: string,
  projectPath: string | undefined,
  shutdown: { hostClosed: boolean; registryClosed: boolean; errors: unknown[] },
): void {
  const directory = path.join(home, 'failure-diagnostics');
  mkdirSync(directory, { recursive: true });
  // Keep the original closed databases and their sidecars in place. Only local
  // Temp receives private diagnostic facts; the test log receives the path.
  console.error(`[world-failure-diagnostics] ${directory}`);
  writeDiagnostic(path.join(directory, 'error.json'), {
    testFailed,
    originalFailure,
    shutdown,
    physical: failureContext?.(),
  });
  const nativeFile =
    projectPath && path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  const manifest = {
    fixtureHome: home,
    projectPath,
    shutdown,
    nativeDatabase: { path: nativeFile, exists: !!nativeFile && existsSync(nativeFile) },
    registryDatabase: {
      path: path.join(home, WORKSPACE_DIRECTORY_NAME, 'data', 'projects.db'),
      exists: existsSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data', 'projects.db')),
    },
    snapshotStatus:
      !shutdown.hostClosed || !shutdown.registryClosed
        ? 'not-read-shutdown-incomplete'
        : nativeFile && existsSync(nativeFile)
          ? 'closed-database-read-pending'
          : 'database-unavailable',
  };
  writeDiagnostic(path.join(directory, 'manifest.json'), manifest);
  if (!shutdown.hostClosed || !shutdown.registryClosed || !nativeFile || !existsSync(nativeFile))
    return;
  const db = new Database(nativeFile, { readonly: true, fileMustExist: true });
  try {
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]
      ).map((row) => row.name),
    );
    const rows = (table: string) =>
      tables.has(table)
        ? { available: true, rows: db.prepare(`SELECT * FROM ${table}`).all() }
        : { available: false };
    writeDiagnostic(path.join(directory, 'goals.json'), rows('closure_pi_enhanced_goals'));
    writeDiagnostic(path.join(directory, 'members.json'), {
      bindings: rows('closure_pi_bindings'),
      sessionMap: rows('closure_pi_session_map'),
      authority: rows('closure_pi_authority'),
    });
    writeDiagnostic(path.join(directory, 'source-update.json'), {
      entries: tables.has('entries')
        ? {
            available: true,
            rows: db
              .prepare(
                "SELECT * FROM entries WHERE json_extract(record,'$.kind') LIKE 'closure.source-update-%'",
              )
              .all(),
          }
        : { available: false },
      occurrences: rows('closure_pi_occurrences'),
    });
  } finally {
    db.close();
  }
  manifest.snapshotStatus = 'closed-database-read-complete';
  writeDiagnostic(path.join(directory, 'manifest.json'), manifest);
}

afterEach(async ({ task }) => {
  // Vitest timeouts fail outside the test body's catch boundary.
  if (task.result?.state === 'fail' && !testFailed) {
    testFailed = true;
    originalFailure = task.result.errors;
  }
  const home = physical.home,
    projectPath = root;
  const shutdown = { hostClosed: false, registryClosed: false, errors: [] as unknown[] };
  try {
    await current?.close();
    shutdown.hostClosed = true;
  } catch (error) {
    shutdown.errors.push(error);
  }
  try {
    closeDb();
    shutdown.registryClosed = true;
  } catch (error) {
    shutdown.errors.push(error);
  }
  const cleanupErrors = [...shutdown.errors];
  try {
    if (testFailed || cleanupErrors.length) {
      if (home) {
        try {
          retainFailedFixture(home, projectPath, shutdown);
        } catch (error) {
          cleanupErrors.push(error);
          try {
            writeDiagnostic(path.join(home, 'failure-diagnostics', 'diagnostic-error.json'), error);
          } catch (writeError) {
            cleanupErrors.push(writeError);
          }
        }
      }
    } else if (home) {
      rmBestEffort(home);
    }
  } finally {
    current = undefined;
    physical.decision = undefined;
    setTaskSlotResolver(undefined);
    _setModelConfigDirForTest(null);
    if (projectPath) revokePath(projectPath);
    root = undefined;
    physical.home = '';
    failureContext = undefined;
    testFailed = false;
    originalFailure = undefined;
  }
  if (cleanupErrors.length)
    throw new AggregateError(
      cleanupErrors,
      'World fixture shutdown or diagnostic retention failed.',
      { cause: cleanupErrors[0] },
    );
});

function projectAndConfiguration(): string {
  physical.home = mkdtempSync(path.join(tmpdir(), 'TEST-enhanced-world-'));
  const projectPath = path.join(physical.home, 'work');
  root = projectPath;
  mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
  allowPath(projectPath);
  writeFileSync(path.join(projectPath, 'chapters', `${chapter}.md`), prose);
  const document = createEmptyProjectDocument('TEST source-bound world workflow');
  document.novel = {
    chapters: [
      {
        id: chapter,
        title: 'Mara',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 'section-1', sort_order: 0, content_file: `chapters/${chapter}.md` }],
      },
    ],
    story_decisions: [],
  };
  document.episode_outlines = episodeOutlinesSchema.parse([
    { id: episode, title: 'Mara', index: 0 },
  ]);
  saveProject(projectPath, document);
  ensureProject({
    name: document.meta.name,
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });

  const configDir = path.join(physical.home, 'model');
  mkdirSync(path.join(configDir, 'keys'), { recursive: true });
  _setModelConfigDirForTest(configDir);
  for (const [index, model] of models.entries())
    writeFileSync(
      path.join(configDir, 'keys', `${model.keyId}.yaml`),
      stringifyFlatYaml({
        id: model.keyId,
        name: model.keyId,
        protocol: 'openai-compatible',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'TEST-not-a-real-key',
        ...(index ? { providerTag: index === 1 ? 'low-moderation' : 'unmoderated' } : {}),
        'models.0.id': model.modelId,
        'models.0.alias': model.modelId,
        'models.0.capability': 'text',
        'models.0.enabled': true,
      }),
    );
  writeFileSync(
    path.join(configDir, 'keys', `${judge.keyId}.yaml`),
    stringifyFlatYaml({
      id: judge.keyId,
      name: judge.keyId,
      protocol: 'openai-compatible',
      apiKey: 'TEST-not-a-real-key',
      decision: flatQuoted(
        JSON.stringify({
          backend: 'google-decisions',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        }),
      ),
      'models.0.id': judge.modelId,
      'models.0.alias': judge.modelId,
      'models.0.capability': 'decision',
      'models.0.enabled': true,
    }),
  );
  const enhanced = enhancedGenerationConfigSchema.parse({
    manualEnabled: true,
    executionMode: 'tvd',
    evaluator: judge,
    taggedRetry: { enabled: true, models: models.slice(1) },
  });
  writeFileSync(
    path.join(configDir, 'enhanced-generation.yaml'),
    stringifyFlatYaml({ enhancedGeneration: flatQuoted(JSON.stringify(enhanced)) }),
  );
  writeFileSync(
    path.join(configDir, 'task-models.yaml'),
    stringifyFlatYaml({
      'extraction.keyId': models[0].keyId,
      'extraction.modelId': models[0].modelId,
    }),
  );
  setTaskSlotResolver((slot) => readTaskModelSlots()?.[slot]);
  setPromptsBaseDir(fileURLToPath(new URL('../../../../agent/prompts/', import.meta.url)));
  expect(readModelConfigFromDisk().enhancedGeneration).toEqual(enhanced);
  return projectPath;
}

// A scripted *physical compiler response*, not a replacement compiler/fidelity
// checker. Native preparation still validates identities, spans, output map and
// the independent decision response, then compiles and runs its actual program.
function proposedIR(prompt: string): EnhancedRequirementIR {
  const input = JSON.parse(prompt) as {
    sources: Array<{ id: string; revision: string; hash: string; kind: string; text: string }>;
    fields: EnhancedRequirementIR['fields'];
    materials: EnhancedRequirementIR['materials'];
  };
  const original = input.sources.find((source) => source.kind === 'requirements')!;
  expect(original.text).toContain('Complete all five original extraction tasks');
  expect(original.text).toContain(prose.trim());
  const sources = input.sources.map(({ id, revision, hash }) => ({ id, revision, hash }));
  const anchors = [
    {
      ...sources.find((source) => source.id === original.id)!,
      locator: `utf16:0:${original.text.length}`,
    },
  ];
  const ids = [...axes.map((axis) => `${axis}-object`), 'grounding', 'publication'];
  return {
    version: 'closure-requirements/1',
    revision: 'TEST-world-proposal-1',
    sources,
    fields: input.fields,
    materials: input.materials,
    requirements: [
      { id: 'five-axis-source-grounding', interpretation: 'semantic', anchors },
      { id: 'native-world-publication', interpretation: 'semantic', anchors },
    ],
    assertions: [
      ...axes.map((axis) => ({
        id: `${axis}-object`,
        requirementIds: ['five-axis-source-grounding'],
        anchors,
        predicate: { kind: 'type' as const, path: [axis], type: 'object' as const },
      })),
      {
        id: 'grounding',
        requirementIds: ['five-axis-source-grounding'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'source-grounded-state-changes',
          revision: '1',
          operands: { axes: [...axes], subjectId: 'mara' },
          materialIds: input.materials.map((material) => material.id),
        },
      },
      {
        id: 'publication',
        requirementIds: ['native-world-publication'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'native-world-publication-inputs-prepared',
          revision: '1',
          operands: { axes: [...axes] },
          materialIds: input.materials.map((material) => material.id),
        },
      },
    ],
    expression: { op: 'all', args: ids.map((id) => ({ op: 'assertion', id })) },
  };
}

it('runs real source-update intake through ordered tagged failures, TVD red/edit/green and world CAS/readback before final goal true', async () => {
  try {
    const projectPath = projectAndConfiguration();
    const prompts = await Promise.all(
      axes.map((axis) => loadAgentPrompt(`event-extractor-${axis}`)),
    );
    const timeline: string[] = [],
      normalModels: string[] = [];
    let proposal: EnhancedRequirementIR | undefined,
      physicalFailure: unknown,
      finalJudgments = 0;
    failureContext = () => ({
      physicalFailure,
      timeline: [...timeline],
      normalModels: [...normalModels],
      finalJudgments,
    });
    const nativeFile = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    const native = <T>(read: (db: Database.Database) => T): T => {
      const db = new Database(nativeFile, { readonly: true });
      try {
        return read(db);
      } finally {
        db.close();
      }
    };
    const savedGoal = () =>
      native((db) => {
        const row = db
          .prepare('SELECT state_json FROM closure_pi_enhanced_goals WHERE goal_key=?')
          .get(`world:${chapter}`) as { state_json: string };
        return JSON.parse(row.state_json) as NativeEnhancedGoalState;
      });
    const projectIdRef: { current?: string } = {};
    const publicationCount = () =>
      (
        getDb()
          .prepare('SELECT COUNT(*) AS count FROM closure_world_generation WHERE project_id=?')
          .get(projectIdRef.current!) as { count: number }
      ).count;

    physical.decision = async (prepared, signal, _limits, onDispatch) => {
      try {
        signal.throwIfAborted();
        onDispatch();
        expect(prepared.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
        expect(prepared.request.model).toEqual(judge);
        const request = prepared.request;
        const payload = JSON.parse(
          request.input
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n'),
        );
        expect(JSON.stringify(payload.originalSources)).toContain(
          'Complete all five original extraction tasks',
        );
        let selected: string;
        if (request.requestId.startsWith('fidelity-')) {
          expect(payload.ir).toEqual(proposal);
          expect(normalModels).toHaveLength(15);
          expect(publicationCount()).toBe(0);
          timeline.push('fidelity');
          selected = 'faithful';
        } else {
          selected = ready(payload.candidate) ? 'completed' : 'not-completed';
          if (request.requestId.startsWith('original-')) {
            expect(ready(payload.candidate)).toBe(false);
            expect(publicationCount()).toBe(0);
            timeline.push('normal-rejected');
          } else if (request.requestId.startsWith('released-goal-')) {
            expect(timeline).toContain('workspace-green');
            expect(savedGoal()).toMatchObject({
              completed: false,
              publication: { status: 'confirmed', receipt: payload.nativeEffects.receipt },
            });
            expect(payload.nativeEffects.readbackConfirmed).toBe(true);
            expect(payload.nativeEffects.receipt.metadata).toMatchObject({
              ok: true,
              published: true,
              generationStatus: 'published',
              episodeId: episode,
            });
            const actual = latestWorldGeneration(projectIdRef.current!, episode)!;
            expect(actual.status).toBe('published');
            expect(actual.generation).toBe(payload.nativeEffects.receipt.metadata.generation);
            expect(publicationCount()).toBe(1);
            expect(ready(payload.candidate)).toBe(true);
            expect(
              native((db) =>
                db
                  .prepare(
                    "SELECT COUNT(*) AS count FROM closure_pi_occurrences WHERE tool_id='write_world_events' AND status='confirmed'",
                  )
                  .get(),
              ),
            ).toEqual({ count: 1 });
            timeline.push('actual-publication-readback');
            finalJudgments++;
          } else expect(request.requestId).toMatch(/^evaluation-/);
        }
        return {
          status: 200,
          body: {
            answers: Object.fromEntries(
              request.questions.map((question) => {
                if (question.type !== 'choice' || !question.choices.includes(selected))
                  throw new Error('unexpected physical decision question');
                return [
                  question.id,
                  {
                    type: 'choice',
                    choice: selected,
                    probabilities: Object.fromEntries(
                      question.choices.map((choice) => [choice, choice === selected ? 1 : 0]),
                    ),
                  },
                ];
              }),
            ),
            usage: { total_input_tokens: 5, total_output_tokens: 0 },
          },
        };
      } catch (cause) {
        physicalFailure = cause;
        throw cause;
      }
    };
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        try {
          const { messages } = call.payload.request;
          const system = messages
            .filter((message) => message.role === 'system')
            .map((message) => message.content)
            .join('\n');
          const text = JSON.stringify(messages);
          expect(
            native((db) =>
              db
                .prepare(
                  "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-action'",
                )
                .get(),
            ),
          ).toEqual({ count: 1 });
          expect(
            native((db) =>
              db
                .prepare(
                  "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-claim'",
                )
                .get(),
            ),
          ).toEqual({ count: 1 });
          let output: string, toolCalls: TextGenerationResponse['toolCalls'];
          if (system.includes('Compile the requested source-bound requirement IR.')) {
            expect(normalModels).toEqual(models.flatMap((model) => axes.map(() => model.modelId)));
            expect(timeline.filter((step) => step === 'normal-rejected')).toHaveLength(3);
            expect(publicationCount()).toBe(0);
            proposal = proposedIR(
              String(messages.filter((message) => message.role === 'user').at(-1)?.content),
            );
            timeline.push('compile');
            output = JSON.stringify(proposal);
          } else if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
            expect(timeline).toContain('fidelity');
            expect(call.payload.ref).toEqual(models[0]);
            expect(text).not.toContain('Unsupported normal claim');
            expect(text).not.toContain('Complete all five original extraction tasks');
            const result = (id: string) => {
              const message = messages.find(
                (message) => message.role === 'tool' && message.toolCallId === id,
              );
              return message ? JSON.parse(String(message.content)) : undefined;
            };
            const assertions = result('world-assertions'),
              red = result('world-red'),
              data = result('world-data');
            const material = result('world-material'),
              written = result('world-write'),
              green = result('world-green');
            const useTool = (name: string, id: string, args: unknown = {}) => {
              toolCalls = [{ name, id, arguments: JSON.stringify(args) }];
            };
            output = '';
            if (!assertions) {
              const view = JSON.parse(
                String(messages.filter((message) => message.role === 'user').at(-1)?.content),
              );
              expect(Object.keys(view).sort()).toEqual(['assertions', 'blankData', 'materials']);
              expect(view.blankData).toEqual(Object.fromEntries(axes.map((axis) => [axis, null])));
              useTool('tvd_read_assertions', 'world-assertions');
            } else if (!red) useTool('tvd_run_validator', 'world-red');
            else if (!data) {
              expect(red).toMatchObject({ ok: true, value: { completed: false } });
              expect(red.value.failures.length).toBeGreaterThan(0);
              timeline.push('workspace-red');
              useTool('tvd_read_data', 'world-data');
            } else if (!material) {
              expect(data).toMatchObject({
                ok: true,
                value: { data: Object.fromEntries(axes.map((axis) => [axis, null])) },
              });
              const chapterMaterial = savedGoal().input!.materials.findIndex(
                (item) => item.source.domain === 'chapter-file',
              );
              expect(chapterMaterial).toBeGreaterThanOrEqual(0);
              useTool('tvd_read_material', 'world-material', {
                materialId: `material-${chapterMaterial + 1}`,
                start: 0,
              });
            } else if (!written) {
              expect(material).toMatchObject({
                ok: true,
                value: { text: prose, start: 0, end: prose.length },
              });
              useTool('tvd_write_data', 'world-write', {
                expectedRevision: data.value.revision,
                data: finalData,
              });
            } else if (!green) {
              expect(written).toMatchObject({ ok: true, value: { revision: 1, data: finalData } });
              useTool('tvd_run_validator', 'world-green');
            } else {
              expect(green).toMatchObject({ ok: true, value: { completed: true, failures: [] } });
              timeline.push('workspace-green');
              output = 'Workspace validation completed.';
            }
          } else {
            expect(proposal).toBeUndefined();
            expect(text).toContain(prose.trim());
            expect(publicationCount()).toBe(0);
            const index = normalModels.length,
              axis = axes[index % axes.length];
            expect(call.payload.ref).toEqual(models[Math.floor(index / axes.length)]);
            expect(system).toContain(prompts[index % axes.length].system);
            normalModels.push(call.payload.ref.modelId);
            output = JSON.stringify(
              extraction(axis, false, `Rejected ${call.payload.ref.modelId} ${axis}`),
            );
          }
          return {
            model: call.payload.ref.modelId,
            text: output,
            finishReason: toolCalls ? 'tool_use' : 'stop',
            ...(toolCalls ? { toolCalls } : {}),
            usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
          };
        } catch (cause) {
          physicalFailure = cause;
          throw cause;
        }
      },
    });
    for (const model of models)
      gateway.setModelHardLimits(model.keyId, model.modelId, {
        version: 1,
        provenance: 'TEST-offline-world-physical-bound',
        contextWindow: 100000,
        maxOutputTokens: 4096,
      });
    current = await openClosureDialogueHost({ projectPath, gateway });
    const input: WorkbenchSourceUpdatePrepareInput = {
      projectPath,
      actionId: 'TEST-world-author-action',
      chapterIds: [chapter],
      stages: ['world'],
    };
    await captureNativeSourceUpdateAction(input, () =>
      captureNativeOperation(
        {
          projectPath,
          runPlan: { planId: 'TEST-world-finite' },
          roles: {
            'source-update-world': {
              slot: 'extraction',
              permissionMode: 'readonly',
              toolCandidates: [],
              maxRounds: 16,
            },
          },
        },
        () => ({ ceilingTokens: 1_000_000 }),
      ),
    );
    const prepared = await current.ports.prepareNativeSourceUpdate!(input);
    const projectId = prepared.packet.work.registryId;
    projectIdRef.current = projectId;
    expect(prepared.state).toBe('prepared');
    expect(prepared.packet.steps.map((step) => step.axis)).toEqual(axes);
    expect(normalModels).toEqual([]);
    expect(publicationCount()).toBe(0);
    const outcome = await current.ports.startNativeSourceUpdate!({
      operation: prepared.operation,
      expectedPacketHash: prepared.packetHash,
    });
    if (physicalFailure) throw physicalFailure;
    expect(outcome.state, outcome.reason).toBe('completed');
    const goal = savedGoal();
    expect(goal).toMatchObject({
      ref: { operation: prepared.operation, goalKey: `world:${chapter}` },
      family: 'world-extraction',
      completed: true,
      normalAttempts: 3,
      solverAttempts: 1,
      publication: { status: 'confirmed' },
    });
    expect(goal.candidate?.data).toEqual(finalData);
    expect(goal.rejectedHashes).toHaveLength(3);
    expect(normalModels).toEqual(models.flatMap((model) => axes.map(() => model.modelId)));
    expect(timeline).toEqual([
      'normal-rejected',
      'normal-rejected',
      'normal-rejected',
      'compile',
      'fidelity',
      'workspace-red',
      'workspace-green',
      'actual-publication-readback',
    ]);
    expect(finalJudgments).toBe(1);
    const generation = latestWorldGeneration(projectId, episode)!;
    expect(generation.recipe?.detail).toMatchObject({
      purpose: 'source-update',
      enhancedCandidate: { goalKey: `world:${chapter}`, candidateSha256: goal.candidate!.hash },
    });
    expect(generation.recipe?.detail).not.toHaveProperty('answerEntries');
    expect(generation.basis?.sourceRefs).toEqual(prepared.packet.selections[0].sourceRefs);
    expect(
      (await readSourceUpdateStageState(projectPath, projectId, [episode]))[0].world.status,
    ).toBe('current');
    const patches = getDb()
      .prepare('SELECT axis,path,value FROM closure_world_patch WHERE project_id=?')
      .all(projectId) as { axis: WorldPatchAxis; path: string; value: string }[];
    expect(patches).toHaveLength(5);
    for (const axis of axes)
      expect(patches.find((patch) => patch.axis === axis)).toMatchObject({
        path: facts[axis].path,
        value: JSON.stringify(facts[axis].value),
      });
    const budgetRefs = native((db) =>
      db
        .prepare(
          "SELECT DISTINCT json_extract(binding_json,'$.runBudget.budgetRef') AS budget_ref FROM closure_pi_bindings WHERE json_extract(binding_json,'$.runBudget.budgetRef') IS NOT NULL",
        )
        .all(),
    ) as { budget_ref: string }[];
    expect(budgetRefs).toHaveLength(1);
    expect(readFileSync(path.join(projectPath, 'chapters', `${chapter}.md`), 'utf8')).toBe(prose);
    const publicFacts = [...outcome.facts];
    let page = outcome;
    while (page.nextCursor) {
      page = await current.ports.readNativeSourceUpdate!({
        operation: prepared.operation,
        cursor: page.nextCursor,
      });
      publicFacts.push(...page.facts);
    }
    const privateMembers = native((db) =>
      db
        .prepare(
          'SELECT DISTINCT conversation_id FROM closure_pi_bindings WHERE conversation_id<>?',
        )
        .all(outcome.conversationId),
    ) as { conversation_id: string }[];
    expect(privateMembers.length).toBeGreaterThan(0);
    expect(publicFacts.length).toBeGreaterThan(0);
    expect(new Set(publicFacts.map((fact) => fact.conversationId))).toEqual(
      new Set([outcome.conversationId]),
    );
    const decisionAttempts = native((db) =>
      db
        .prepare(
          "SELECT attempt_id,conversation_id,json_extract(outcome_json,'$.nativeDecision.budgetRef') AS budget_ref FROM closure_pi_attempts WHERE json_type(outcome_json,'$.nativeDecision') IS NOT NULL",
        )
        .all(),
    ) as { attempt_id: string; conversation_id: string; budget_ref: string }[];
    // Judges may use qualified child carriers; their account is the original
    // root budget, without requiring an invented root-conversation attempt.
    expect(decisionAttempts.length).toBeGreaterThan(0);
    expect(new Set(decisionAttempts.map((attempt) => attempt.budget_ref))).toEqual(
      new Set([budgetRefs[0].budget_ref]),
    );
    const memberIds = new Set([
      outcome.conversationId,
      ...privateMembers.map((member) => member.conversation_id),
    ]);
    for (const attempt of decisionAttempts)
      expect(memberIds.has(attempt.conversation_id)).toBe(true);
    for (const attempt of decisionAttempts)
      expect(
        publicFacts.some((fact) => fact.kind === 'attempt' && fact.key === attempt.attempt_id),
      ).toBe(false);
  } catch (error) {
    testFailed = true;
    originalFailure = error;
    throw error;
  }
}, 180_000);
