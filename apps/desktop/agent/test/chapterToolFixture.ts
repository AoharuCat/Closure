import { createHash } from 'node:crypto';
import type { ToolContext } from '../src/types';
import { canonicalJsonString } from '../src/gateway/canonical';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { z } from 'zod';
import { nativeReadContextSchema } from '@closure/shared-contracts';
import type { SkillExecutorRef } from '../src/types';

export async function installAbsentUnitWorldSource(projectPath: string) {
  const { registry } = await import('../src/tool/registry');
  registry.register({
    id: 'build_world_snapshot',
    description: 'Read isolated unit world (no registered database)',
    parameters: z.object({ projection: z.enum(['state', 'cognition', 'presence']) }),
    execute: async (_input, context) => {
      if (context.projectPath !== projectPath) throw new Error('unit-chapter:foreign-world-source');
      return {
        title: 'build_world_snapshot',
        output: '',
        metadata: { ok: false, reason: 'project_not_registered' },
      };
    },
  });
}

/** Tool-metadata unit boundary: observable source reads, never a model/authority grant. */
export async function fixtureChapterTool() {
  const { writeChapterTool } = await import('../src/tool/write-chapter');
  return {
    ...writeChapterTool,
    execute: async (...args: Parameters<typeof writeChapterTool.execute>) => {
      const [params, context] = args;
      const { registry } = await import('../src/tool/registry');
      if (!registry.get('build_world_snapshot'))
        registry.register({
          id: 'build_world_snapshot',
          description: 'Read the isolated unit project world source',
          parameters: z.object({ projection: z.enum(['state', 'cognition', 'presence']) }),
          execute: async (_input, ctx) => {
            if (ctx.projectPath !== context.projectPath)
              throw new Error('unit-chapter:foreign-world-source');
            return {
              title: 'build_world_snapshot',
              output: '',
              metadata: { ok: false, reason: 'project_not_registered' },
            };
          },
        });
      const prepare: NonNullable<SkillExecutorRef['prepareChapterOperation']> = async (
        sessionId,
        artifacts,
        control,
      ) => {
        const project = yaml.parse(
          readFileSync(path.join(context.projectPath, 'project.yaml'), 'utf8'),
        );
        if (
          sessionId !== context.sessionId ||
          control.basis?.version !== 1 ||
          JSON.stringify(control.basis.project) !== JSON.stringify(project) ||
          JSON.stringify(artifacts.native_chapter_source_basis) !== JSON.stringify(control.basis)
        ) {
          throw new Error('unit-chapter:source-basis-mismatch');
        }
        if (control.basis.world.state !== 'absent')
          throw new Error('unit-chapter:world-fixture-required');
      };
      const skillExecutor = context.skillExecutor;
      if (!skillExecutor) return writeChapterTool.execute(params, context);
      const needsUnitReadScope =
        !context.nativeTurnReference &&
        !context.manualChapter &&
        !skillExecutor.resolveNativeReadContext;
      const nativeTurnReference = needsUnitReadScope
        ? { sessionId: context.sessionId, originalRequestId: 'UNIT-fixture-original' }
        : context.nativeTurnReference;
      const resolveNativeReadContext: NonNullable<
        SkillExecutorRef['resolveNativeReadContext']
      > = async (sessionId, _original, episodeId) => {
        const targetEp = episodeId ?? params.episodeId ?? 'ep1';
        let orderedEpisodeIds: string[] = [targetEp];
        try {
          const rawProject = yaml.parse(
            readFileSync(path.join(context.projectPath, 'project.yaml'), 'utf8'),
          ) as
            | {
                novel?: {
                  episode_outlines?:
                    | { episodes?: Array<{ id?: string; index?: number }> }
                    | Array<{ id?: string; index?: number }>;
                };
                episode_outlines?:
                  | { episodes?: Array<{ id?: string; index?: number }> }
                  | Array<{ id?: string; index?: number }>;
              }
            | undefined;
          const eo = rawProject?.novel?.episode_outlines ?? rawProject?.episode_outlines;
          const list = Array.isArray(eo) ? eo : Array.isArray(eo?.episodes) ? eo.episodes : [];
          const ids = list
            .filter(
              (e): e is { id: string; index?: number } =>
                typeof e?.id === 'string' && e.id.length > 0,
            )
            .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
            .map((e) => e.id);
          if (ids.length > 0) {
            orderedEpisodeIds = ids.includes(targetEp) ? ids : [...ids, targetEp];
          }
        } catch {
          // Fallback to single target episode when project.yaml is absent or malformed in error-path tests.
        }
        const targetOrdinal = Math.max(0, orderedEpisodeIds.indexOf(targetEp));
        return {
          status: 'qualified' as const,
          context: nativeReadContextSchema.parse({
            version: 1,
            workId: 'UNIT-fixture-work',
            projectPath: context.projectPath,
            sessionId,
            originalRequestId: 'UNIT-fixture-original',
            target: { episodeId: targetEp, targetOrdinal },
            presentationOrder: {
              orderedEpisodeIds,
              witnessSha256: createHash('sha256')
                .update(JSON.stringify(orderedEpisodeIds))
                .digest('hex'),
            },
            h: { kind: 'chapter-bounded', targetOrdinal, includeTargetPreEdit: true },
            t: { kind: 'unknown', reason: 'UNIT-fixture-story-time-not-selected' },
            pov: { kind: 'author' },
            provenance: {
              source: 'native-question',
              questionEntryId: 'UNIT-question',
              answerEntryId: 'UNIT-answer',
            },
            contextSha256: createHash('sha256')
              .update(
                JSON.stringify({
                  projectPath: context.projectPath,
                  sessionId,
                  targetEp,
                  orderedEpisodeIds,
                }),
              )
              .digest('hex'),
          }),
        };
      };
      const wrappedExecutor: SkillExecutorRef = {
        ...skillExecutor,
        ...(!skillExecutor.prepareChapterOperation ? { prepareChapterOperation: prepare } : {}),
        ...(needsUnitReadScope && !skillExecutor.resolveNativeReadContext
          ? { resolveNativeReadContext }
          : {}),
        ...(needsUnitReadScope && !skillExecutor.observeNativeChapterWorldSource
          ? { observeNativeChapterWorldSource: async () => ({ state: 'absent' as const }) }
          : {}),
        ...(needsUnitReadScope && !skillExecutor.qualifyChapterLanding
          ? { qualifyChapterLanding: async () => true }
          : {}),
      };
      return writeChapterTool.execute(params, {
        ...context,
        ...(nativeTurnReference ? { nativeTurnReference } : {}),
        skillExecutor: wrappedExecutor,
      });
    },
  };
}

/** Explicit unit stand-in for a prequalified author action, never a production grant. */
export function unitChapterAuthorAction(
  context: ToolContext,
  validate: (
    params: Parameters<NonNullable<SkillExecutorRef['runChapterAuthorAction']>>[1],
    action: string | undefined,
  ) => void,
): NonNullable<SkillExecutorRef['runChapterAuthorAction']> {
  const source = readFileSync(path.join(context.projectPath, 'project.yaml'), 'utf8');
  return async (sessionId, params, execute, action) => {
    if (sessionId !== context.sessionId) throw new Error('unit-chapter:foreign-author');
    validate(params, action);
    const assertCurrent = async () => {
      if (
        context.abort.aborted ||
        readFileSync(path.join(context.projectPath, 'project.yaml'), 'utf8') !== source
      )
        throw new Error('unit-chapter:stale-author-action');
    };
    await assertCurrent();
    return execute({
      operation: { projectPath: context.projectPath, sessionId, originalRequestId: params.runId },
      occurrenceKey: `unit-author:${action}:${params.runId}`,
      toolId: 'chapter_write',
      paramsHash: createHash('sha256').update(canonicalJsonString(params)).digest('hex'),
      manifestRevision: 'unit-chapter-v1',
      conversationId: sessionId,
      requestId: params.runId,
      assertCurrent,
    });
  };
}
