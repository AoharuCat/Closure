import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  ChapterCandidate,
  NativeDialoguePorts,
  PiNativeChapterSourceBasis,
  PiNativeOccurrenceContext,
  StoryDecision,
} from '@closure/shared-contracts';
import { acceptChapterCandidateCore } from '@closure/shared-contracts';
import { createWorkflowRuntime } from '@closure/desktop-agent';
import {
  createNativeChapterOperation,
  NATIVE_CHAPTER_OPERATION,
  NATIVE_CHAPTER_SOURCE_BASIS,
} from '../../../agent/src/nodes/native-chapter-operation';
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../main/runtime/nativeChapterSourceReceipt';
import { currentNativeToolOccurrence } from '../main/runtime/piDurable/nativeOperationTool';

type AuthorParams = {
  chapterId: string;
  runId: string;
  candidate: unknown;
  storyDecisions?: unknown;
};
type SourceTransition = {
  chapterId: string;
  relativePath: string;
  before: { project: Record<string, unknown>; fileBytes: Buffer | null };
  after: { project: Record<string, unknown>; fileBytes: Buffer };
};
type WriteHooks = {
  beforeWrite(): Promise<void>;
  afterWrite(transition: SourceTransition): Promise<void>;
};

/**
 * Handler-unit fixture: the chapter business runner and BFF reader are doubles.
 * Author effects use a finite, genuinely captured main intake, SQLite operation,
 * source validator and production occurrence context. No display snapshot grants
 * authority. The only model response is this owned in-process responder.
 */
export function createClosureChainIpcNativeFixture() {
  const toolRuntime = createWorkflowRuntime();
  const candidates = toolRuntime.captureChapterRoleToolCandidates('execution');
  const operations = new Map<
    string,
    { projectPath: string; operation: ReturnType<typeof createNativeChapterOperation> }
  >();
  const closers: Array<() => Promise<void>> = [];
  return {
    candidates,
    async prepare(projectPath: string, parentSessionId: string): Promise<void> {
      const previous = operations.get(parentSessionId);
      if (previous) {
        if (previous.projectPath !== projectPath) throw new Error('ipc-fixture:foreign-session');
        return;
      }
      const ref = { keyId: 'closure-ipc-fixture', modelId: 'bounded' };
      const gateway = createGatewayModels({
        gatewayDispatch: async (call) => {
          call.signal?.throwIfAborted();
          return {
            model: ref.modelId,
            text: 'Owned finite chapter intake.',
            finishReason: 'stop',
            usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
          };
        },
      });
      gateway.setModelHardLimits(ref.keyId, ref.modelId, {
        version: 1,
        provenance: 'closure-ipc-owned-responder',
        contextWindow: 4096,
        maxOutputTokens: 128,
      });
      const host = await openClosureDialogueHost({
        projectPath,
        gateway,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 8192 }) },
      });
      closers.push(() => host.close());
      const basis: PiNativeChapterSourceBasis = {
        version: 1,
        project: readNativeChapterProjectDocument(projectPath),
        style: existsSync(path.join(projectPath, 'settings', 'style.md'))
          ? {
              state: 'present',
              sha256: createHash('sha256')
                .update(readFileSync(path.join(projectPath, 'settings', 'style.md')))
                .digest('hex'),
            }
          : { state: 'absent' },
        world: { state: 'absent' },
        priorChapters: [],
      };
      const validator = await createNativeChapterSourceValidator({
        projectPath,
        basis,
        readOriginalSourceRevisions: (request) =>
          host.ports.readNativeOperationSourceRevisions!(request),
        readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
      });
      const capture = captureNativeOperation(
        {
          projectPath,
          runPlan: { planId: 'closure-ipc-owned-author' },
          roles: {
            intake: {
              slot: 'configured-default',
              permissionMode: 'execution',
              maxRounds: 1,
              maxOutputTokens: 128,
            },
            'chain-mutation': {
              slot: 'configured-default',
              permissionMode: 'execution',
              maxRounds: 1,
              toolCandidates: candidates['chain-mutation'],
            },
          },
        },
        () => ({ ceilingTokens: 8192 }),
      );
      const nativeParentId = randomUUID();
      const invocationKey = `chapter:${nativeParentId}`;
      const root = await host.ports.runNativeOperationRoot!({
        projectPath,
        source: 'chapter-chain',
        invocationKey,
        attempt: 1,
        capture,
        role: 'intake',
        rootCallKey: 'fixture-intake',
        systemPrompt: 'Owned finite handler fixture.',
        userContent: 'Admit this current author operation.',
        abort: new AbortController().signal,
        sourceRevisions: validator.sourceRevisions,
        validateSource: validator.validateSource,
        onOperationBound: (operation) => validator.bindOperation(operation),
      });
      const ports: NativeDialoguePorts = {
        ...host.ports,
        createNativeChapterSourceValidator: async (input) =>
          createNativeChapterSourceValidator({
            ...input,
            readOriginalSourceRevisions: (request) =>
              host.ports.readNativeOperationSourceRevisions!(request),
            readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
          }),
      };
      const operation = createNativeChapterOperation({
        ports,
        projectPath,
        parentSessionId: nativeParentId,
        resuming: false,
        artifacts: {
          [NATIVE_CHAPTER_OPERATION]: {
            source: 'chapter-chain',
            invocationKey,
            attempt: 1,
            local: true,
            operation: root.operation,
          },
          [NATIVE_CHAPTER_SOURCE_BASIS]: basis,
        },
      });
      operations.set(parentSessionId, { projectPath, operation });
    },
    async runAuthorAction<T>(
      sessionId: string,
      params: AuthorParams,
      execute: (occurrence: PiNativeOccurrenceContext) => Promise<T>,
      actionKey = 'accept',
    ): Promise<T> {
      const saved = operations.get(sessionId);
      if (!saved) throw new Error('ipc-fixture:original-unavailable');
      return saved.operation.runAction(
        'accept_chapter_candidate',
        `${actionKey}:${params.chapterId}:${params.runId}`,
        params,
        execute,
      );
    },
    nativeFacts(sessionId: string) {
      const saved = operations.get(sessionId);
      const operation = saved?.operation.operation;
      if (!saved || !operation) throw new Error('ipc-fixture:original-unavailable');
      const db = new Database(
        path.join(saved.projectPath, '.closure', 'runtime', 'pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        const rows = db
          .prepare(`SELECT o.*, a.revisions_json FROM closure_pi_occurrences o
          JOIN closure_pi_authority a ON a.scope='session' AND a.scope_id=o.session_id
          WHERE o.origin='native-operation-tool' ORDER BY o.occurrence_key`)
          .all() as Array<Record<string, unknown>>;
        const occurrences = rows.filter((row) => {
          const revisions = JSON.parse(String(row.revisions_json)) as Record<string, string>;
          const producer = JSON.parse(revisions['closure.native-tool-producer']) as {
            operation: typeof operation;
          };
          return JSON.stringify(producer.operation) === JSON.stringify(operation);
        });
        const conversationIds = new Set(
          occurrences.map((row) => {
            const revisions = JSON.parse(String(row.revisions_json)) as Record<string, string>;
            return String(
              (JSON.parse(revisions['closure.native-tool-producer']) as { conversationId: string })
                .conversationId,
            );
          }),
        );
        const attempts = (
          db.prepare('SELECT * FROM closure_pi_attempts ORDER BY attempt_id').all() as Array<
            Record<string, unknown>
          >
        ).filter((row) => conversationIds.has(String(row.conversation_id)));
        return { occurrences, attempts };
      } finally {
        db.close();
      }
    },
    async close(): Promise<void> {
      operations.clear();
      while (closers.length) await closers.pop()!();
    },
  };
}

/** Narrow BFF persistence double: real core transition, disk bytes and write hooks. */
export async function persistIpcFixtureCandidate(
  projectPath: string,
  chapterId: string,
  runId: string,
  candidate: ChapterCandidate,
  storyDecisions: StoryDecision[] | undefined,
  captureSource: true,
  hooks: WriteHooks,
): Promise<SourceTransition> {
  if (captureSource !== true || !currentNativeToolOccurrence())
    throw new Error('ipc-fixture:author-occurrence-required');
  const project = readNativeChapterProjectDocument(projectPath);
  const beforeProject = structuredClone(project);
  const result = acceptChapterCandidateCore({
    project: project as unknown as Parameters<typeof acceptChapterCandidateCore>[0]['project'],
    chapterId,
    runId,
    candidate,
    storyDecisions,
    nowISO: new Date().toISOString(),
  });
  if (!result) throw new Error('ipc-fixture:chapter-unavailable');
  const target = path.join(projectPath, result.mdPath);
  const before = {
    project: beforeProject,
    fileBytes: existsSync(target) ? readFileSync(target) : null,
  };
  await hooks.beforeWrite();
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, result.mdContent);
  const body: SourceTransition = {
    chapterId,
    relativePath: result.mdPath,
    before,
    after: {
      project: readNativeChapterProjectDocument(projectPath),
      fileBytes: readFileSync(target),
    },
  };
  await hooks.afterWrite(body);
  await hooks.beforeWrite();
  const updated = result.updatedProject;
  updated.meta.version = (updated.meta.version ?? 0) + 1;
  writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(updated));
  const after = {
    project: readNativeChapterProjectDocument(projectPath),
    fileBytes: readFileSync(target),
  };
  await hooks.afterWrite({ chapterId, relativePath: result.mdPath, before: body.after, after });
  return { chapterId, relativePath: result.mdPath, before, after };
}

/** The story-sync unit supplies its physical field-writer dependency, not a grant. */
export function persistIpcFixtureField(projectPath: string, field: string, data: unknown) {
  if (field !== 'world_setting') throw new Error('ipc-fixture:field-not-arranged');
  const project = readNativeChapterProjectDocument(projectPath);
  const metadata = (project.field_metadata ?? {}) as Record<
    string,
    { version?: number; locked?: boolean }
  >;
  const previous = metadata[field] ?? {};
  if (previous.locked) throw new Error('ipc-fixture:field-locked');
  project[field] = data;
  project.field_metadata = {
    ...metadata,
    [field]: { ...previous, version: (previous.version ?? 0) + 1 },
  };
  writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(project));
  return { syncEvent: {}, staleFields: [] };
}
