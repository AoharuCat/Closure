import { taskUpsertSchema } from '@closure/shared-contracts/server';
import * as dbMod from '@closure/storage-engine/db';
import {
  listTasks,
  upsertTask,
  updateTaskStatus,
  deleteTask,
} from '@closure/storage-engine/db/taskRepository';
import { createDomainActionRegistrar } from '../security/domainAction';
import {
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

function lookupTaskProjectIdSafe(taskId: unknown): string | undefined {
  if (typeof taskId !== 'string' || !taskId.trim()) return undefined;
  try {
    const isDbOpenFn = (dbMod as { isDbOpen?: () => boolean }).isDbOpen;
    if (typeof isDbOpenFn === 'function' && !isDbOpenFn()) return undefined;
    const row = dbMod
      .getDb()
      .prepare('SELECT project_id FROM tasks WHERE task_id = ?')
      .get(taskId) as { project_id?: string } | undefined;
    return typeof row?.project_id === 'string' ? row.project_id : undefined;
  } catch {
    return undefined;
  }
}

export function registerTaskIpc() {
  const registrar = createDomainActionRegistrar({ frame: 'main' });
  const taskTarget = (taskId: string) => {
    const projectId = lookupTaskProjectIdSafe(taskId);
    return projectId ? { projectId } : undefined;
  };

  registrar.action<[string, number?], ReturnType<typeof listTasks>>({
    channel: 'task:list',
    resolveProjectTarget: (projectId) => ({ projectId }),
    handler: (_ctx, projectId, limit) => listTasks(projectId, limit),
  });

  registrar.action<[ReturnType<typeof taskUpsertSchema.parse>], void>({
    channel: 'task:upsert',
    schema: taskUpsertSchema,
    sandboxWrite: 'write',
    handler: ({ event }, parsed) => {
      const existingProjectId = lookupTaskProjectIdSafe(parsed.taskId);
      if (existingProjectId) {
        assertNotShowcaseSandboxWrite({ projectId: existingProjectId, event });
        assertSenderBoundToProject(event, { projectId: existingProjectId, channel: 'task:upsert' });
        if (existingProjectId !== parsed.projectId) {
          throw new Error('task:upsert: cross-project access denied');
        }
      }
      upsertTask(parsed);
    },
  });

  registrar.action<[string, string, string?], void>({
    channel: 'task:update-status',
    auth: 'optional-project-bound',
    sandboxWrite: 'write',
    resolveProjectTarget: taskTarget,
    handler: (_ctx, taskId, status, errorMessage) => updateTaskStatus(taskId, status, errorMessage),
  });

  registrar.action<[string], void>({
    channel: 'task:delete',
    auth: 'optional-project-bound',
    sandboxWrite: 'write',
    resolveProjectTarget: taskTarget,
    handler: (_ctx, taskId) => deleteTask(taskId),
  });
}
