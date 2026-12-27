import { useShallow } from 'zustand/react/shallow';
import {
  deepInquiryProposalPayloadSchema,
  type DeepInquiryProposalPayload,
  type DeepReadingDocCandidate,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import {
  buildDeepInquiryProposalKey,
  ensureBoundChatSessionId,
  useDeepInquiryStore,
} from '../../shared/store/deepInquiryStore';
import { listReadingDocs } from '../../shared/api/deepInquiryApi';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { dispatchDeepCreativeHandoff } from '../deep-creative/v2/deepCreativeHandoff';
import { useI18n } from '../../shared/i18n/useI18n';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { FieldError } from '../../shared/components/feedback';

import type { AgentMessage } from '../../shared/store/agentSlice';
import { isAuthorUserMessage, parseChildTag } from './messageGrouping';

// Align with backend proposalDetector.ts: negative lookahead prevents an unclosed inline
// `<DEEP_INQUIRY_PROPOSAL>` mention from swallowing prose up to a later closing tag.
const COMPLETE_PROPOSAL_RE =
  /<DEEP_INQUIRY_PROPOSAL>((?:(?!<DEEP_INQUIRY_PROPOSAL>)[\s\S])*?)<\/DEEP_INQUIRY_PROPOSAL>/gi;
// Strip only a genuine trailing streaming/unclosed proposal payload (empty tail, fenced JSON, or JSON object)
// so an inline prose mention like "提到 <DEEP_INQUIRY_PROPOSAL> 概念..." never swallows following prose.
const TRAILING_PARTIAL_RE = /(?:\r?\n)?<DEEP_INQUIRY_PROPOSAL>\s*(?:```[\s\S]*|\{[\s\S]*)?$/i;
const CODE_FENCE_WRAPPER_RE = /^\s*```(?:json|jsonc)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i;

function normalizeProposalField(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function extractDeepInquiryProposals(raw: string): {
  cleanText: string;
  proposals: DeepInquiryProposalPayload[];
} {
  if (!raw || !/<DEEP_INQUIRY_PROPOSAL>/i.test(raw)) {
    return { cleanText: raw, proposals: [] };
  }
  const parsedList: DeepInquiryProposalPayload[] = [];
  const withoutComplete = raw.replace(COMPLETE_PROPOSAL_RE, (_match, innerJson: string) => {
    try {
      const trimmed = innerJson.trim();
      const fenceMatch = CODE_FENCE_WRAPPER_RE.exec(trimmed);
      const jsonText = (fenceMatch ? fenceMatch[1]! : trimmed).trim();
      const parsed = JSON.parse(jsonText) as unknown;
      const validated = deepInquiryProposalPayloadSchema.safeParse(parsed);
      if (validated.success) {
        parsedList.push(validated.data);
      }
    } catch {
      // Malformed JSON inside proposal tag is silently stripped so raw tags never leak to prose.
    }
    return '';
  });
  const cleanText = withoutComplete.replace(TRAILING_PARTIAL_RE, '').trimEnd();

  // Deduplicate by proposalId and normalized title/rootQuestion, keeping the latest valid entry,
  // and enforce at most 1 rendered proposal card per assistant message.
  const dedupedReversed: DeepInquiryProposalPayload[] = [];
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const seenQuestions = new Set<string>();
  for (let i = parsedList.length - 1; i >= 0; i -= 1) {
    const item = parsedList[i]!;
    const idKey = normalizeProposalField(item.proposalId);
    const titleKey = normalizeProposalField(item.title);
    const questionKey = normalizeProposalField(item.rootQuestion);
    if (
      (idKey && seenIds.has(idKey)) ||
      (titleKey && seenTitles.has(titleKey)) ||
      (questionKey && seenQuestions.has(questionKey))
    ) {
      continue;
    }
    if (idKey) seenIds.add(idKey);
    if (titleKey) seenTitles.add(titleKey);
    if (questionKey) seenQuestions.add(questionKey);
    dedupedReversed.push(item);
  }
  const latestValid = dedupedReversed[0];
  return { cleanText, proposals: latestValid ? [latestValid] : [] };
}

/**
 * Within each explicit logical user turn (following a real non-synthetic user prompt),
 * if multiple settled leader assistant messages emit valid `<DEEP_INQUIRY_PROPOSAL>` cards,
 * suppress all earlier messages so only the latest valid message renders its card.
 * Bare leading historical assistant fixtures without a preceding user prompt stay untouched.
 */
export function deriveSuppressedDeepInquiryProposalMessageIds(
  renderableMessages: readonly AgentMessage[],
): ReadonlySet<string> {
  const suppressed = new Set<string>();
  let inUserTurn = false;
  let turnProposalMessageIds: string[] = [];

  const flushTurn = () => {
    if (inUserTurn && turnProposalMessageIds.length > 1) {
      for (let i = 0; i < turnProposalMessageIds.length - 1; i += 1) {
        suppressed.add(turnProposalMessageIds[i]!);
      }
    }
    turnProposalMessageIds = [];
  };

  for (const m of renderableMessages) {
    if (isAuthorUserMessage(m)) {
      flushTurn();
      inUserTurn = true;
      continue;
    }
    if (!inUserTurn) continue;
    if (m.role !== 'assistant' || m.streaming === true) continue;
    if (parseChildTag(m.content ?? '') !== null) continue;
    if (extractDeepInquiryProposals(m.content ?? '').proposals.length > 0) {
      turnProposalMessageIds.push(m.id);
    }
  }
  flushTurn();
  return suppressed;
}

export interface DeepInquiryProposalCardProps {
  proposal: DeepInquiryProposalPayload;
  messageId?: string;
}

const DEFAULT_PROPOSAL_UI_STATE = { status: 'idle' as const };

function matchReadingDocIds(
  docs: readonly DeepReadingDocCandidate[],
  proposal: DeepInquiryProposalPayload,
): string[] {
  const haystack = `${proposal.title}\n${proposal.rootQuestion}`.toLowerCase();
  const matched: string[] = [];
  for (const doc of docs) {
    const title = doc.title.trim().toLowerCase();
    const titleNoExt = title.replace(/\.[^./\\]+$/, '').trim();
    const baseName = doc.relPath
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.[^.]+$/, '')
      .trim()
      .toLowerCase();
    const hitTitle =
      (title.length >= 2 && haystack.includes(title)) ||
      (titleNoExt.length >= 2 && haystack.includes(titleNoExt));
    const hitBase = Boolean(baseName && baseName.length >= 2 && haystack.includes(baseName));
    if (hitTitle || hitBase) {
      matched.push(doc.docId);
      if (matched.length >= 3) break;
    }
  }
  return matched;
}

export function DeepInquiryProposalCard({ proposal, messageId }: DeepInquiryProposalCardProps) {
  const isDeepRead = proposal.scenarioId === 'deep-read';
  const { resolvedLocale, agentSessionId, projectPath } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      agentSessionId: s.agentSessionId,
      projectPath: s.currentProject?.path,
    })),
  );
  const {
    proposalKey,
    uiState,
    matchedExistingRunId,
    matchedExistingReadingId,
    diCreateRun,
    diStartReading,
    diSetProposalState,
    diRequestOpenWorkbench,
  } = useDeepInquiryStore(
    useShallow((s) => {
      const key = buildDeepInquiryProposalKey({
        projectPath,
        sessionId: agentSessionId,
        messageId,
        proposalId: proposal.proposalId,
      });
      const resolvedState =
        s.diProposalsById[key] ??
        (key !== proposal.proposalId ? s.diProposalsById[proposal.proposalId] : undefined) ??
        DEFAULT_PROPOSAL_UI_STATE;
      let existingRunId: string | undefined;
      let existingReadingId: string | undefined;
      const targetTitle = proposal.title.trim();
      const targetQuestion = proposal.rootQuestion.trim();
      if (isDeepRead) {
        if (
          (resolvedState.status === 'idle' ||
            (resolvedState.status === 'started' && !resolvedState.readingSessionId)) &&
          agentSessionId &&
          Array.isArray(s.diReadingSessions) &&
          s.diReadingSessions.length > 0
        ) {
          const matchedRead = s.diReadingSessions.find(
            (sess) =>
              sess.sourceSessionId === agentSessionId &&
              targetTitle.length > 0 &&
              sess.title.trim() === targetTitle,
          );
          existingReadingId = matchedRead?.sessionId;
        }
      } else if (
        resolvedState.status === 'idle' &&
        agentSessionId &&
        Array.isArray(s.diRuns) &&
        s.diRuns.length > 0
      ) {
        const matched = s.diRuns.find(
          (run) =>
            run.sourceSessionId === agentSessionId &&
            ((targetTitle.length > 0 && run.title.trim() === targetTitle) ||
              (targetQuestion.length > 0 && run.rootQuestion.trim() === targetQuestion)),
        );
        existingRunId = matched?.runId;
      }
      return {
        proposalKey: key,
        uiState: resolvedState,
        matchedExistingRunId: existingRunId,
        matchedExistingReadingId: existingReadingId,
        diCreateRun: s.diCreateRun,
        diStartReading: s.diStartReading,
        diSetProposalState: s.diSetProposalState,
        diRequestOpenWorkbench: s.diRequestOpenWorkbench,
      };
    }),
  );
  const { t } = useI18n(resolvedLocale);
  const effectiveRunId = isDeepRead ? undefined : (uiState.runId ?? matchedExistingRunId);
  const effectiveReadingId = isDeepRead
    ? (uiState.readingSessionId ?? matchedExistingReadingId)
    : undefined;
  const effectiveStatus =
    uiState.status === 'idle' && (effectiveRunId || effectiveReadingId)
      ? 'started'
      : uiState.status;

  if (effectiveStatus === 'dismissed') {
    return (
      <div
        className="di-upgrade-proposal-card di-upgrade-proposal-card--dismissed"
        data-testid="di-proposal-dismissed"
        data-proposal-id={proposal.proposalId}
      >
        <span>{t('agent.inquiryProposalDismissed')}</span>
      </div>
    );
  }

  const handleConfirm = async () => {
    if (effectiveStatus === 'starting') return;
    const activeKey = proposalKey;
    diSetProposalState(activeKey, { status: 'starting', error: undefined });
    if (isDeepRead) {
      const originProjectPath = projectPath ?? useAppStore.getState().currentProject?.path;
      const isSameProject = () =>
        !originProjectPath ||
        sameProjectPath(useAppStore.getState().currentProject?.path, originProjectPath);
      let resolvedDocIds = (proposal.docIds ?? []).map((id) => id.trim()).filter(Boolean);
      if (resolvedDocIds.length === 0 && originProjectPath) {
        const listed = await listReadingDocs({ projectPath: originProjectPath });
        if (!isSameProject()) {
          diSetProposalState(activeKey, { status: 'idle', error: undefined });
          return;
        }
        if (listed.ok && listed.docs.length > 0) {
          resolvedDocIds = matchReadingDocIds(listed.docs, proposal);
        }
      }
      if (resolvedDocIds.length === 0) {
        dispatchDeepCreativeHandoff({
          target: 'deep_read_dag',
          prompt: proposal.rootQuestion,
          sourceLabel: proposal.title,
        });
        diSetProposalState(activeKey, { status: 'idle', error: undefined });
        diRequestOpenWorkbench({ mode: 'read', readingSessionId: null });
        return;
      }
      const sourceSessionId = await ensureBoundChatSessionId(proposal.title);
      if (!isSameProject()) {
        diSetProposalState(activeKey, { status: 'idle', error: undefined });
        return;
      }
      const res = await diStartReading({
        ...(originProjectPath ? { projectPath: originProjectPath } : {}),
        docIds: resolvedDocIds,
        title: proposal.title,
        focusPrompt: proposal.rootQuestion,
        initialAction: 'overview',
        ...(sourceSessionId ? { sourceSessionId } : {}),
      });
      if (!isSameProject()) {
        diSetProposalState(activeKey, { status: 'idle', error: undefined });
        return;
      }
      if (res?.ok && res.session) {
        diSetProposalState(activeKey, {
          status: 'started',
          readingSessionId: res.session.sessionId,
        });
        diRequestOpenWorkbench({ mode: 'read', readingSessionId: res.session.sessionId });
      } else {
        diSetProposalState(activeKey, {
          status: 'idle',
          error: res?.error ?? t('deepCreative.view.loadFailed'),
        });
      }
      return;
    }
    const res = await diCreateRun({
      title: proposal.title,
      rootQuestion: proposal.rootQuestion,
      scenarioId: proposal.scenarioId,
      genrePreset: proposal.genrePreset,
      sisterParallel: proposal.suggestedSisters,
      budget: { unlimitedCeiling: true },
      sourceSessionId: agentSessionId ?? undefined,
    });
    if (res?.ok && res.run) {
      diSetProposalState(activeKey, { status: 'started', runId: res.run.runId });
      diRequestOpenWorkbench({ mode: 'inquiry', runId: res.run.runId });
    } else {
      diSetProposalState(activeKey, {
        status: 'idle',
        error: res?.error ?? t('deepCreative.view.loadFailed'),
      });
    }
  };

  const handleDismiss = () => {
    diSetProposalState(proposalKey, { status: 'dismissed' });
  };

  return (
    <aside
      className="di-upgrade-proposal-card"
      data-testid="di-proposal-card"
      data-proposal-id={proposal.proposalId}
    >
      <div className="di-upgrade-proposal-card__head">
        <span className="di-upgrade-proposal-card__kicker">
          {t(isDeepRead ? 'agent.inquiryProposalTitleRead' : 'agent.inquiryProposalTitle')}
        </span>
        <Badge appearance="tint" shape="rounded">
          {t(`agent.inquiryProposalPreset_${proposal.genrePreset}`)}
        </Badge>
        {typeof proposal.relatedDocsCount === 'number' && proposal.relatedDocsCount > 0 && (
          <Badge appearance="outline" shape="rounded">
            {t('agent.inquiryProposalDocsBadge', { count: proposal.relatedDocsCount })}
          </Badge>
        )}
      </div>

      <strong className="di-upgrade-proposal-card__title">{proposal.title}</strong>
      <p className="di-upgrade-proposal-card__reason">{proposal.reasonSummary}</p>

      <div className="di-upgrade-proposal-card__meta">
        {t('agent.inquiryProposalMeta', {
          minutes: proposal.estimatedMinutes,
          sisters: proposal.suggestedSisters,
        })}
      </div>

      {uiState.error && (
        <FieldError className="di-upgrade-proposal-card__error">{uiState.error}</FieldError>
      )}

      <div className="di-upgrade-proposal-card__actions">
        {effectiveStatus === 'started' && effectiveRunId ? (
          <>
            <span className="di-upgrade-proposal-card__started">
              {t('agent.inquiryProposalStarted')}
            </span>
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="openInNew" />}
              data-proposal-open-run={effectiveRunId}
              onClick={() => diRequestOpenWorkbench({ mode: 'inquiry', runId: effectiveRunId })}
            >
              {t('agent.inquiryProposalOpenWorkbench')}
            </Button>
          </>
        ) : effectiveStatus === 'started' && effectiveReadingId ? (
          <>
            <span className="di-upgrade-proposal-card__started">
              {t('agent.inquiryProposalStartedRead')}
            </span>
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="openInNew" />}
              data-proposal-open-reading={effectiveReadingId}
              onClick={() =>
                diRequestOpenWorkbench({ mode: 'read', readingSessionId: effectiveReadingId })
              }
            >
              {t('agent.inquiryProposalOpenWorkbench')}
            </Button>
          </>
        ) : (
          <>
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name={isDeepRead ? 'book' : 'sparkle'} />}
              disabled={effectiveStatus === 'starting'}
              data-proposal-confirm={proposal.proposalId}
              onClick={() => void handleConfirm()}
            >
              {effectiveStatus === 'starting'
                ? t('agent.inquiryProposalStarting')
                : t(
                    isDeepRead
                      ? 'agent.inquiryProposalConfirmRead'
                      : 'agent.inquiryProposalConfirm',
                  )}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              disabled={effectiveStatus === 'starting'}
              data-proposal-dismiss={proposal.proposalId}
              onClick={handleDismiss}
            >
              {t('agent.inquiryProposalDismiss')}
            </Button>
          </>
        )}
      </div>
    </aside>
  );
}
