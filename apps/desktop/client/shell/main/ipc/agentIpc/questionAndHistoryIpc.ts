import path, { resolve as resolvePath } from 'node:path';
import {
  withProjectPersistenceAdmission,
  type ExecuteSkillRequest,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  WORKBENCH_DISCUSSION_QUESTION_PREFIX,
  workbenchDiscussionPlanRefSchema,
  type NativeDialoguePorts,
  type ResolveQuestionAnswer,
} from '@closure/shared-contracts';
import { captureAuthorizedNativeProject } from '../../core/nativeProjectAuthority';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getLogger } from '@closure/shell-core/logger';
import {
  nativeDialoguePorts,
  readSessionPresentationHistory,
} from '../../runtime/piDurable/dialogueHostRegistry';
import type { DomainActionRegistrar } from '../../security/domainAction';
import { createMethodologyMaintenanceRead } from '../methodologyMaintenance';
import { enrichNativeSessionPresentation } from '../nativeSessionPresentation';
import * as projectIpc from '../projectIpc';
import { assertAgentSenderBound } from './degradationFace';
import {
  acquireProjectRun,
  isProjectLeaderRunActive,
  registerStreamAbortController,
  unregisterStreamAbortController,
} from './runLeaseRegistry';
import type { StreamMessageFn } from './streamMessageIpc';

const logger = getLogger();
const { getSenderWatchedProjectDir } = projectIpc;

export function registerQuestionAndHistoryIpc(
  reg: DomainActionRegistrar,
  runtime: WorkflowRuntime,
  streamMessage: StreamMessageFn,
  resolveExternalTurnMode: NonNullable<NativeDialoguePorts['resolveExternalTurnMode']>,
): void {
  const recoveredSubmissions = new Map<
    string,
    { answer: string; result: Promise<{ fallback: boolean }> }
  >();

  reg.action<[string, string, ResolveQuestionAnswer, string?]>({
    channel: 'agent:resolve-question',
    auth: 'frame-only',
    resolveProjectTarget: (_sessionId, _questionId, _answer, projectPath) => ({
      ...(projectPath !== undefined ? { projectPath } : {}),
    }),
    handler: async (ctx, sessionId, questionId, answer, projectPath) => {
      const event = ctx.event;
      assertNotShowcaseSandboxWrite({ projectPath, event });
      assertAgentSenderBound(event, projectPath, 'agent:resolve-question');
      const kind = (answer as { kind?: unknown } | null | undefined)?.kind;
      if (kind !== 'candidate' && kind !== 'write') {
        throw new Error(`invalid answer: kind must be "candidate" or "write", got ${String(kind)}`);
      }
      const index = (answer as { index?: unknown }).index;
      const text = (answer as { text?: unknown }).text;
      if (
        kind === 'candidate' &&
        (typeof index !== 'number' || !Number.isInteger(index) || index < 0)
      ) {
        throw new Error(
          `invalid answer: candidate index must be a non-negative integer, got ${String(index)}`,
        );
      }
      if (kind === 'write' && (typeof text !== 'string' || !text.trim()))
        throw new Error('invalid answer: write text must be a non-empty string');
      const answerKey = JSON.stringify(kind === 'candidate' ? { kind, index } : { kind, text });
      const cached = runtime.getSession(sessionId);
      const selected = projectPath === undefined ? undefined : resolvePath(projectPath);
      if (
        cached &&
        selected !== undefined &&
        normalizeProjectKey(cached.projectPath) !== normalizeProjectKey(selected)
      )
        throw new Error('native-question-project-mismatch');
      const session = cached ?? runtime.getSession(sessionId, selected);
      if (!session) throw new Error('session not found');
      assertNotShowcaseSandboxWrite({ projectPath: session.projectPath, event });
      assertAgentSenderBound(event, session.projectPath, 'agent:resolve-question');
      const manualAnswerAssociation = sessionId.startsWith('manual-chapter-')
        ? captureAuthorizedNativeProject(event, session.projectPath)
        : undefined;
      const key = `${normalizeProjectKey(session.projectPath)}\0${sessionId}\0${questionId}`;
      const previous = recoveredSubmissions.get(key);
      if (previous) {
        if (previous.answer !== answerKey) throw new Error('native-question-answer-conflict');
        return previous.result;
      }
      const view = await enrichNativeSessionPresentation(session, readSessionPresentationHistory);
      const raced = recoveredSubmissions.get(key);
      if (raced) {
        if (raced.answer !== answerKey) throw new Error('native-question-answer-conflict');
        return raced.result;
      }
      const recovered = view.pendingQuestions?.find(
        (question) => question.questionId === questionId && question.nativeRecovery !== undefined,
      );
      if (questionId.startsWith('native-recovery:') && !recovered)
        throw new Error('native-question-recovery-expired');
      let payload:
        | { kind: 'candidate'; index: number; text: string }
        | { kind: 'write'; text: string };
      if (kind === 'candidate') {
        const headline = view.pendingQuestions?.find(
          (question) => question.questionId === questionId,
        )?.candidates?.[index as number]?.headline;
        if (headline === undefined)
          throw new Error(
            `invalid answer: candidate index ${index} not resolvable for question "${questionId}"`,
          );
        payload = { kind: 'candidate', index: index as number, text: headline };
      } else payload = { kind: 'write', text: text as string };
      const readContextQuestion = view.pendingQuestions?.find(
        (question) => question.questionId === questionId,
      )?.readContextQuestion;
      if (readContextQuestion && !recovered) {
        if (payload.kind !== 'candidate' || !nativeDialoguePorts.answerNativeReadContextQuestion)
          throw new Error('read-context-exact-candidate-required');
        await nativeDialoguePorts.answerNativeReadContextQuestion({
          projectPath: session.projectPath,
          sessionId,
          ref: readContextQuestion,
          answer: payload,
        });
        const resolved = await runtime.resolveQuestion(
          sessionId,
          questionId,
          payload,
          session.projectPath,
        );
        if (resolved.fallback) throw new Error('read-context-answer-recorded-new-input-required');
        return { fallback: false };
      }
      if (questionId.startsWith(WORKBENCH_DISCUSSION_QUESTION_PREFIX)) {
        const pending = view.pendingQuestions?.find(
          (question) => question.questionId === questionId,
        );
        if (
          !pending?.discussionPlan ||
          payload.kind !== 'candidate' ||
          ![0, 1].includes(payload.index)
        )
          throw new Error('workbench-discussion-exact-candidate-required');
        const plan = workbenchDiscussionPlanRefSchema.parse(pending.discussionPlan);
        if (
          plan.projectPath !== session.projectPath ||
          plan.sessionId !== sessionId ||
          questionId !== `${WORKBENCH_DISCUSSION_QUESTION_PREFIX}${plan.id}`
        )
          throw new Error('workbench-discussion-answer-target-mismatch');
        if (!nativeDialoguePorts.answerNativeDiscussionPlan)
          throw new Error('workbench-discussion-port-unavailable');
        await nativeDialoguePorts.answerNativeDiscussionPlan({
          projectPath: session.projectPath,
          sessionId,
          plan,
          questionId,
          answerId: `candidate:${plan.entryId}:${payload.index}`,
          answer: { kind: 'candidate', index: payload.index as 0 | 1, text: payload.text },
        });
        const resolved = await runtime.resolveQuestion(
          sessionId,
          questionId,
          payload,
          session.projectPath,
        );
        if ((resolved as { fallback?: boolean }).fallback === true)
          throw new Error('workbench-discussion-answer-recorded-explicit-continuation-required');
        return { fallback: false };
      }
      if (recovered?.nativeRecovery) {
        session.pendingQuestions = view.pendingQuestions;
        if (readContextQuestion && payload.kind !== 'candidate')
          throw new Error('read-context-exact-candidate-required');
        const continuation = {
          ...structuredClone(recovered.nativeRecovery.reference),
          ...(readContextQuestion && payload.kind === 'candidate'
            ? { readContext: { question: readContextQuestion, answer: payload } }
            : {}),
        };
        const operation = (async () => {
          if (session.status === 'running' || isProjectLeaderRunActive(session.projectPath))
            throw new Error('run already active for session');
          await runtime.resolveQuestion(sessionId, questionId, payload, session.projectPath);
          const authorMessage = session.messages.at(-1);
          if (
            !authorMessage ||
            authorMessage.role !== 'user' ||
            authorMessage.nativeRecovery === undefined
          )
            throw new Error('native-question-answer-not-persisted');
          const result = streamMessage(
            null,
            { sessionId, content: authorMessage.content },
            continuation,
          );
          void result.catch((error) =>
            logger.error(
              { sessionId, err: error instanceof Error ? error.message : String(error) },
              'native recovered author continuation failed',
            ),
          );
          return { fallback: false };
        })();
        recoveredSubmissions.set(key, { answer: answerKey, result: operation });
        try {
          return await operation;
        } catch (error) {
          recoveredSubmissions.delete(key);
          throw error;
        }
      }
      if (manualAnswerAssociation && questionId.startsWith('chapter-content:')) {
        manualAnswerAssociation.assertCurrent();
        if (!nativeDialoguePorts.answerNativeManualChapterQuestion)
          throw new Error('native-manual-chapter-answer-port-unavailable');
        const committed = await nativeDialoguePorts.answerNativeManualChapterQuestion({
          projectPath: session.projectPath,
          sessionId,
          questionId,
          answer: payload,
        });
        manualAnswerAssociation.assertCurrent();
        if (!committed) throw new Error('native-manual-chapter-question-unavailable');
        const resolved = runtime.resolveQuestion(
          sessionId,
          questionId,
          payload,
          session.projectPath,
        );
        return { fallback: resolved.fallback === true };
      }
      const resolved = (await runtime.resolveQuestion(
        sessionId,
        questionId,
        payload,
        session.projectPath,
      )) as unknown;
      return {
        fallback: (resolved as { fallback?: unknown } | null | undefined)?.fallback === true,
      };
    },
  });

  reg.action<[string, string?]>({
    channel: 'agent:list-pending-questions',
    auth: 'frame-only',
    handler: async (ctx, sessionId, projectPath) => {
      assertAgentSenderBound(ctx.event, projectPath, 'agent:list-pending-questions');
      const cached = runtime.getSession(sessionId);
      const selected = projectPath === undefined ? undefined : resolvePath(projectPath);
      if (
        cached &&
        selected !== undefined &&
        normalizeProjectKey(cached.projectPath) !== normalizeProjectKey(selected)
      )
        return [];
      const session = cached ?? runtime.getSession(sessionId, selected);
      if (!session) return [];
      assertAgentSenderBound(ctx.event, session.projectPath, 'agent:list-pending-questions');
      const view = await enrichNativeSessionPresentation(session, readSessionPresentationHistory);
      session.pendingQuestions = view.pendingQuestions;
      return runtime.listPendingQuestions(sessionId, session.projectPath);
    },
  });

  reg.action<[string]>({
    channel: 'agent:list-skills',
    auth: 'frame-only',
    handler: async (_ctx, projectPath) => {
      const skills = await runtime.listSkills(projectPath);
      const { existsSync, lstatSync, readFileSync } = await import('node:fs');
      return skills.map((skill) => {
        if (skill.learned === true || !skill.location) return skill;
        const skillMdPath = path.join(skill.location, 'SKILL.md');
        if (!existsSync(skillMdPath)) return skill;
        try {
          const stat = lstatSync(skillMdPath);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65_536) return skill;
          const raw = readFileSync(skillMdPath, 'utf8')
            .replace(/^\uFEFF/, '')
            .replace(/\r\n/g, '\n');
          if (!raw.startsWith('---\n')) return skill;
          const endIdx = raw.indexOf('\n---', 3);
          if (endIdx < 0) return skill;
          if (/^[ \t]*learned[ \t]*:[ \t]*true[ \t]*(?:#.*)?$/im.test(raw.slice(4, endIdx))) {
            return { ...skill, learned: true };
          }
        } catch {
          // Ignore optional learned frontmatter read failures.
        }
        return skill;
      });
    },
  });

  reg.action<[string, string?]>({
    channel: 'agent:get-methodology-recommendation',
    auth: 'frame-only',
    handler: async (ctx, projectPath, sessionId) => {
      const selected = getSenderWatchedProjectDir(ctx.event.sender.id);
      if (!selected || normalizeProjectKey(selected) !== normalizeProjectKey(projectPath))
        return null;
      if (!sessionId) return runtime.getMethodologyRecommendation(projectPath);
      const assertRequestCurrent = () => {
        const current = getSenderWatchedProjectDir(ctx.event.sender.id);
        if (!current || normalizeProjectKey(current) !== normalizeProjectKey(projectPath))
          throw new Error('native-methodology-maintenance-project-unassociated');
      };
      return runtime.getMethodologyRecommendation(
        projectPath,
        createMethodologyMaintenanceRead({
          runtime,
          projectPath,
          sessionId,
          assertRequestCurrent,
          isBusy: () => isProjectLeaderRunActive(projectPath),
          registerAbort: (controller) => registerStreamAbortController(sessionId, controller),
          unregisterAbort: (controller) => unregisterStreamAbortController(sessionId, controller),
          resolveExternalTurnMode,
        }),
      );
    },
  });

  reg.action<[string, string, (string | ExecuteSkillRequest)?]>({
    channel: 'agent:execute-skill',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (ctx, sessionId, skillName, request) => {
      const session = runtime.getSession(sessionId);
      assertNotShowcaseSandboxBilling({ projectPath: session?.projectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, session?.projectPath, 'agent:execute-skill');
      const gate = session
        ? acquireProjectRun(session.projectPath, sessionId)
        : { ok: true as const, release: () => {} };
      if (!gate.ok) {
        logger.info(
          { projectPath: session?.projectPath, sessionId, heldBy: gate.held.sessionId },
          'agent execute-skill rejected: another run active in this project',
        );
        return {
          status: 'rejected',
          code: 'project_run_active',
          heldBySessionId: gate.held.sessionId,
          projectPath: gate.held.projectPath,
        };
      }
      try {
        const execute = () => runtime.executeSkillByName(sessionId, skillName, request);
        return await (session?.projectPath
          ? withProjectPersistenceAdmission(session.projectPath, execute)
          : execute());
      } finally {
        gate.release();
      }
    },
  });
}
