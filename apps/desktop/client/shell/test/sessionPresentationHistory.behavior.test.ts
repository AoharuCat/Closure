import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineExtension, defineTask, type EntryId } from '@earendil-works/pi-durable';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { openRuntimeFixture } from './piDurable/piDurableFixture';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { readSessionPresentationHistory } from '@closure/pi-runtime-host/runtime/piDurable/sessionPresentationHistory';
import { enrichNativeSessionPresentation } from '../main/ipc/nativeSessionPresentation';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    revokePath(root);
    if (
      path.dirname(root) !== tmpdir() ||
      !path.basename(root).startsWith('cold-native-presentation-')
    )
      throw new Error('fixture cleanup scope');
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
const usage = {
  input: 4,
  output: 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 6,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function message(provider: string, model: string, responseModel?: string): AssistantMessage {
  return {
    role: 'assistant',
    provider,
    model,
    ...(responseModel
      ? {
          responseModel,
          diagnostics: [
            {
              type: 'closure.external-usage',
              timestamp: 1,
              details: {
                modelIdentity: { requestedModelId: model, reportedModelIds: [responseModel] },
              },
            },
          ],
        }
      : {}),
    api: 'closure-gateway',
    content: [{ type: 'text', text: 'persisted fixture answer' }],
    usage,
    stopReason: 'stop',
    timestamp: 1,
  };
}
async function seed() {
  const project = mkdtempSync(path.join(tmpdir(), 'cold-native-presentation-'));
  roots.push(project);
  allowPath(project);
  const file = path.join(project, '.closure', 'runtime', 'pi-durable.sqlite');
  mkdirSync(path.dirname(file), { recursive: true });
  const runtime = await openRuntimeFixture({ dbPath: file });
  try {
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      BACKGROUND_CONTEXT,
    );
    const entries = await conversation.commit(
      async (tx) => [
        await tx.appendEntry(conversation.id, {
          kind: 'pi.assistant',
          model: [message('saved-cli-key', 'haiku', 'different-gateway-id')],
        }),
        await tx.appendEntry(conversation.id, {
          kind: 'pi.assistant',
          model: [message('saved-api-key', 'gpt-4.1-mini')],
        }),
      ],
      BACKGROUND_CONTEXT,
    );
    const projection = defineTask<Record<string, never>, { phase: 'append' }, { entryId: EntryId }>(
      {
        name: 'cold.presentation.projection',
        version: 1,
        initial: () => ({ phase: 'append' }),
        phases: {
          append: async (_task, api, context) => {
            await api.commit(async (tx) => {
              const entry = await tx.appendEntry(api.conversationId, {
                kind: 'pi.assistant',
                model: [message('later-key', 'later-model')],
              });
              return {
                status: 'terminal',
                outcome: { status: 'completed', result: { entryId: entry.id } },
              };
            }, context);
          },
        },
        abort: async (_task, api, context) => {
          await api.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context);
        },
      },
    );
    runtime.registry.install(defineExtension({ name: 'cold.presentation', tasks: [projection] }));
    const taskId = await conversation.commit(
      (tx) => tx.createTask(projection, {}, { ownership: { kind: 'conversation' } }),
      BACKGROUND_CONTEXT,
    );
    const task = await runtime.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    const branch = await conversation.fork(
      entries[0].id,
      { ownership: { kind: 'ownerless' } },
      BACKGROUND_CONTEXT,
    );
    runtime.adapter.transactionSync((tx) => {
      tx.runSync(
        "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES (?,'session','source',?,1)",
        project,
        String(conversation.id),
      );
      tx.runSync(
        "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES (?,'session','branch',?,1)",
        project,
        String(branch.id),
      );
    });
    return { project, file, conversationId: String(conversation.id), entries, taskId, task };
  } finally {
    await runtime.close();
  }
}
function facts(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    return {
      owner: db.prepare('SELECT * FROM closure_pi_owner').all(),
      tasks: db.prepare('SELECT record FROM tasks ORDER BY id').all(),
      attempts: db.prepare('SELECT * FROM closure_pi_attempts ORDER BY attempt_id').all(),
    };
  } finally {
    db.close();
  }
}
describe('readonly native cold presentation history', () => {
  it('reads persisted model facts and actual completed task outcomes after closing the writer, without recovery or admission writes', async () => {
    const source = await seed();
    const before = facts(source.file);
    const page = await readSessionPresentationHistory({
      projectPath: source.project,
      sessionId: 'source',
    });
    expect(page.status, JSON.stringify(page)).toBe('ok');
    if (page.status !== 'ok') throw new Error(page.status === 'error' ? page.error : 'aborted');
    expect(page.conversationId).toBe(source.conversationId);
    expect(page.entries.at(-1)?.raw.presentationTask).toMatchObject({
      id: source.taskId,
      state: { status: 'terminal', outcome: { status: 'completed' } },
    });
    const session = {
      id: 'source',
      projectPath: source.project,
      messages: source.entries.map((entry) => ({
        role: 'assistant',
        nativeEntryId: String(entry.id),
        content: 'saved view',
      })),
    };
    const view = await enrichNativeSessionPresentation(session, readSessionPresentationHistory);
    expect(view.messages.map((item) => item.generatedBy)).toEqual([
      { keyId: 'saved-cli-key', modelId: 'haiku', reportedModelIds: ['different-gateway-id'] },
      { keyId: 'saved-api-key', modelId: 'gpt-4.1-mini' },
    ]);
    expect(facts(source.file)).toEqual(before);
    expect(session.messages[0]).not.toHaveProperty('generatedBy');
  });
  it('uses exact fork cutoffs and scoped cursors; path aliases share the same project-local mapping', async () => {
    const source = await seed();
    const alias =
      process.platform === 'win32'
        ? source.project.replaceAll('\\', '/').toUpperCase() + '/'
        : source.project + '/';
    const first = await readSessionPresentationHistory({
      projectPath: alias,
      sessionId: 'source',
      limit: 1,
    });
    expect(first.status, JSON.stringify(first)).toBe('ok');
    if (first.status !== 'ok') throw new Error(first.status === 'error' ? first.error : 'aborted');
    expect(first.nextCursor).toBeDefined();
    const second = await readSessionPresentationHistory({
      projectPath: source.project,
      sessionId: 'source',
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.status).toBe('ok');
    const branch = await readSessionPresentationHistory({
      projectPath: source.project,
      sessionId: 'branch',
    });
    expect(branch.status).toBe('ok');
    if (branch.status !== 'ok')
      throw new Error(branch.status === 'error' ? branch.error : 'aborted');
    expect(branch.entries.map((entry) => entry.entryId)).toEqual([String(source.entries[0].id)]);
    expect(
      await readSessionPresentationHistory({
        projectPath: source.project,
        sessionId: 'branch',
        cursor: first.nextCursor,
      }),
    ).toEqual({ status: 'error', error: 'native-presentation-cursor-invalid' });
    expect(
      await readSessionPresentationHistory({ projectPath: source.project, sessionId: 'missing' }),
    ).toEqual({ status: 'error', error: 'native-session-missing' });
  });
});
