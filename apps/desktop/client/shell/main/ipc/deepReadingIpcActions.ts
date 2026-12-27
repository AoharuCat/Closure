import { z } from 'zod';
import {
  DEEP_INQUIRY_CHANNELS,
  DEEP_READING_CHANNELS,
  deepReadingSyncToChatInputSchema,
  sessionTrackScopeSchema,
  type DeepReadingDetailResult,
  type DeepReadingListDocsResult,
  type DeepReadingListResult,
  type DeepReadingSyncToChatResult,
} from '@closure/shared-contracts';
import type { DomainActionContext } from '../security/domainAction';
import { payloadHasAdultOnlyContent } from '../runtime/deepInquiry/inquiryGraphV20';
import { listDeepReadingDocs } from '../runtime/deepInquiry/pageIndexTools';
import {
  getDeepReadingDetail,
  listDeepReadingSessions,
  syncReadingTurnToChat,
} from '../runtime/deepInquiry/readingEngine';

export interface DeepReadingIpcActionDeps {
  readonly projectAction: <TInput extends { projectPath: string }, TResult>(cfg: {
    channel: string;
    schema: z.ZodType<TInput>;
    mode: 'read' | 'write' | 'billing' | ((input: TInput) => 'read' | 'write' | 'billing');
    dualTrack?: boolean;
    redactDto?: boolean;
    handler: (
      ctx: DomainActionContext & { projectPath: string },
      parsed: TInput,
    ) => TResult | Promise<TResult>;
  }) => void;
  readonly safeInquiryIdSchema: z.ZodString;
  readonly assertSafeInquiryId: (raw: string, label: 'runId' | 'sessionId') => string;
  readonly shouldShortCircuitEmptyInquiryRead: (
    projectPath: string,
    isShowcaseSandbox: boolean,
  ) => boolean;
  readonly canAccessAdult: (projectPath: string, allowAdult: boolean, rawInput: unknown) => boolean;
}

export function registerDeepReadingIpcActions(deps: DeepReadingIpcActionDeps): void {
  const trackScopeFields = {
    requestedTrack: sessionTrackScopeSchema.optional(),
    targetChapterId: z.string().trim().min(1).max(200).optional(),
  };
  const projectOnlySchema = z.object({ projectPath: z.string().min(1), ...trackScopeFields });
  const readingDetailSchema = projectOnlySchema.extend({
    sessionId: deps.safeInquiryIdSchema,
    physicalPage: z.number().int().positive().optional(),
  });
  const syncReadingSchema = deepReadingSyncToChatInputSchema.extend({
    sessionId: deps.safeInquiryIdSchema,
    ...trackScopeFields,
  });

  deps.projectAction({
    channel: DEEP_INQUIRY_CHANNELS.listReadingSessions,
    schema: projectOnlySchema,
    mode: 'read',
    dualTrack: true,
    handler: ({ projectPath, isShowcaseSandbox, allowAdult }): DeepReadingListResult => {
      if (deps.shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox))
        return { ok: true, sessions: [] };
      const res = listDeepReadingSessions({ projectPath });
      return allowAdult
        ? res
        : { ...res, sessions: res.sessions.filter((s) => !payloadHasAdultOnlyContent(s)) };
    },
  });

  deps.projectAction({
    channel: DEEP_INQUIRY_CHANNELS.getReadingDetail,
    schema: readingDetailSchema,
    mode: 'read',
    dualTrack: true,
    handler: ({ projectPath, isShowcaseSandbox, allowAdult }, parsed): DeepReadingDetailResult => {
      const notFound: DeepReadingDetailResult = {
        ok: false,
        error: `未找到共读会话：${parsed.sessionId}`,
        turns: [],
      };
      if (deps.shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox)) return notFound;
      const res = getDeepReadingDetail({ ...parsed, projectPath });
      return !allowAdult && res.ok && payloadHasAdultOnlyContent(res) ? notFound : res;
    },
  });

  deps.projectAction({
    channel: DEEP_READING_CHANNELS.listReadingDocs,
    schema: projectOnlySchema,
    mode: 'read',
    dualTrack: true,
    handler: ({ projectPath, allowAdult }, parsed): DeepReadingListDocsResult =>
      listDeepReadingDocs(projectPath, {
        allowAdult: deps.canAccessAdult(projectPath, allowAdult, parsed),
        ...(parsed.targetChapterId ? { targetChapterId: parsed.targetChapterId } : {}),
      }),
  });

  deps.projectAction({
    channel: DEEP_READING_CHANNELS.syncReadingTurnToChat,
    schema: syncReadingSchema,
    mode: 'write',
    dualTrack: true,
    handler: ({ projectPath, allowAdult }, parsed): Promise<DeepReadingSyncToChatResult> =>
      syncReadingTurnToChat({
        ...parsed,
        sessionId: deps.assertSafeInquiryId(parsed.sessionId, 'sessionId'),
        projectPath,
        allowAdult: deps.canAccessAdult(projectPath, allowAdult, parsed),
      }),
  });
}
