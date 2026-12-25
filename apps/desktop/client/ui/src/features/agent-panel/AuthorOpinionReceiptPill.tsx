import './agent-narrative-incidents.css';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  AuthorOpinionReceiptPill as AuthorOpinionReceiptContract,
  HindsightScope,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { AgentMessage } from '../../shared/store/agentSlice';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

export const WRITING_RULES_TAB_INTENT_EVENT = 'closure:writing-rules-tab' as const;
export const WRITING_RULES_TAB_WINDOW_KEY = '__CLOSURE_WRITING_RULES_TAB__' as const;

export interface AuthorOpinionReceiptPayload extends AuthorOpinionReceiptContract {
  chapterId?: string | null;
  retainedCount?: number;
  allUnitIds?: string[];
  allReceipts?: AuthorOpinionReceiptContract[];
  clampedAdultFromGlobal?: boolean;
  rebuiltModels?: string[];
  pillLabel?: string;
}

function normalizeChapterId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

type StreamOpinionEvent = {
  type?: string;
  sessionId?: string;
  projectPath?: string;
  data?: unknown;
};

type AgentMessageWithReceipt = AgentMessage & {
  opinionReceiptPill?: AuthorOpinionReceiptPayload | null;
};

function isReceiptPayload(raw: unknown): raw is AuthorOpinionReceiptPayload {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  return (
    typeof candidate.unitId === 'string' &&
    candidate.unitId.trim().length > 0 &&
    typeof candidate.summary === 'string' &&
    candidate.summary.trim().length > 0
  );
}

/**
 * Subscribe to `agent:stream-event` for `opinion_receipt` events on the active session
 * and bind each receipt to the corresponding assistant message ID without mutating store slices.
 */
export function useSessionOpinionReceipts(
  sessionId: string | null | undefined,
  projectPath: string | null | undefined,
  messages: readonly AgentMessage[],
): Readonly<Record<string, AuthorOpinionReceiptPayload>> {
  const [byMessageId, setByMessageId] = useState<Record<string, AuthorOpinionReceiptPayload>>({});
  const pendingRef = useRef<AuthorOpinionReceiptPayload | null>(null);
  const latestAssistantIdRef = useRef<string | null>(null);

  const latestAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg && msg.role === 'assistant') return msg.id;
    }
    return null;
  }, [messages]);
  latestAssistantIdRef.current = latestAssistantId;

  useEffect(() => {
    setByMessageId({});
    pendingRef.current = null;
  }, [sessionId, projectPath]);

  useEffect(() => {
    if (!latestAssistantId || !pendingRef.current) return;
    const pending = pendingRef.current;
    pendingRef.current = null;
    setByMessageId((prev) => ({ ...prev, [latestAssistantId]: pending }));
  }, [latestAssistantId]);

  useEffect(() => {
    const onStream = getDesktopNamespace('agent')?.onAgentStreamEvent;
    if (typeof onStream !== 'function') return;
    const unsubscribe = onStream((rawEvent: unknown) => {
      if (!rawEvent || typeof rawEvent !== 'object') return;
      const evt = rawEvent as StreamOpinionEvent;
      if (evt.type !== 'opinion_receipt') return;
      if (evt.sessionId && sessionId && evt.sessionId !== sessionId) return;
      if (evt.projectPath && projectPath && !sameProjectPath(evt.projectPath, projectPath)) return;
      if (!isReceiptPayload(evt.data)) return;

      const targetId = latestAssistantIdRef.current;
      if (targetId) {
        setByMessageId((prev) => ({
          ...prev,
          [targetId]: evt.data as AuthorOpinionReceiptPayload,
        }));
      } else {
        pendingRef.current = evt.data;
      }
    });
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [projectPath, sessionId]);

  return byMessageId;
}

export function extractMessageOpinionReceipt(
  message: AgentMessage,
  sessionReceipts?: Readonly<Record<string, AuthorOpinionReceiptPayload>>,
): AuthorOpinionReceiptPayload | null {
  const inline = (message as AgentMessageWithReceipt).opinionReceiptPill;
  if (inline && isReceiptPayload(inline)) return inline;
  return sessionReceipts?.[message.id] ?? null;
}

export interface AuthorOpinionReceiptPillProps {
  receipt: AuthorOpinionReceiptPayload | null | undefined;
  projectPath?: string;
  chapterId?: string | null;
  readOnly?: boolean;
}

export function AuthorOpinionReceiptPill({
  receipt,
  projectPath: explicitProjectPath,
  chapterId,
  readOnly = false,
}: AuthorOpinionReceiptPillProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const writingChapterId = useAppStore((s) => s.writingChapterId);
  const activeChapterId = useAppStore((s) => s.activeChapterId);
  const agentViewReadonly = useAppStore((s) => s.agentViewReadonly);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);

  const [expanded, setExpanded] = useState(false);
  const [busyAction, setBusyAction] = useState<'retract' | 'chapter' | 'global' | null>(null);
  const [retracted, setRetracted] = useState(false);
  const [activeScope, setActiveScope] = useState<HindsightScope>(receipt?.scope ?? 'project');
  const bodyId = useId();

  useEffect(() => {
    setRetracted(false);
    setActiveScope(receipt?.scope ?? 'project');
  }, [receipt?.receiptId, receipt?.unitId, receipt?.scope]);

  const projectPath = explicitProjectPath ?? currentProject?.path ?? '';
  const effectiveChapterId =
    normalizeChapterId(chapterId) ??
    normalizeChapterId(receipt?.chapterId) ??
    normalizeChapterId(writingChapterId) ??
    normalizeChapterId(activeChapterId);
  const isSandbox = isSandboxShowcaseMeta(currentProject);
  const isReadOnly = readOnly || agentViewReadonly || isSandbox;

  const storedCount = useMemo(() => {
    if (!receipt) return 0;
    if (typeof receipt.retainedCount === 'number' && receipt.retainedCount > 0) {
      return receipt.retainedCount;
    }
    if (Array.isArray(receipt.allUnitIds) && receipt.allUnitIds.length > 0) {
      return receipt.allUnitIds.length;
    }
    if (Array.isArray(receipt.allReceipts) && receipt.allReceipts.length > 0) {
      return receipt.allReceipts.length;
    }
    return 1;
  }, [receipt]);

  const detailReceipts = useMemo(() => {
    if (!receipt || !Array.isArray(receipt.allReceipts)) return [];
    return receipt.allReceipts.filter((item): item is AuthorOpinionReceiptContract =>
      Boolean(item && typeof item.summary === 'string' && item.summary.trim().length > 0),
    );
  }, [receipt]);

  const handleRetract = useCallback(async () => {
    if (!receipt || busyAction || retracted) return;
    if (isSandbox) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (isReadOnly || !projectPath) return;
    const retractFn = getDesktopNamespace('craft')?.hindsightRetract;
    if (typeof retractFn !== 'function') {
      showToast(t('agent.opinionReceipt.bridgeUnavailable'), 'warning');
      return;
    }
    setBusyAction('retract');
    try {
      await retractFn({
        projectPath,
        unitId: receipt.unitId,
        ...(receipt.directiveId ? { directiveId: receipt.directiveId } : {}),
        reason: 'author_retracted_from_chat_pill',
        recordAntiRelearnTombstone: true,
      });
      setRetracted(true);
      showToast(t('agent.opinionReceipt.retractedToast'), 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(t('agent.opinionReceipt.actionFailed', { message: msg }), 'error');
    } finally {
      setBusyAction(null);
    }
  }, [
    busyAction,
    isReadOnly,
    isSandbox,
    projectPath,
    receipt,
    resolvedLocale,
    retracted,
    showToast,
    t,
  ]);

  const handlePromoteScope = useCallback(
    async (targetScope: 'chapter' | 'global') => {
      if (!receipt || busyAction || retracted) return;
      if (isSandbox) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      if (isReadOnly || !projectPath) return;
      if (targetScope === 'chapter' && !effectiveChapterId) return;
      if (targetScope === 'global' && receipt.ratingScope === 'adult_only') {
        showToast(t('agent.opinionReceipt.adultGlobalBlocked'), 'warning');
        return;
      }
      const promoteFn = getDesktopNamespace('craft')?.hindsightPromoteScope;
      if (typeof promoteFn !== 'function') {
        showToast(t('agent.opinionReceipt.bridgeUnavailable'), 'warning');
        return;
      }
      setBusyAction(targetScope);
      try {
        const res = await promoteFn({
          projectPath,
          unitId: receipt.unitId,
          targetScope,
          ...(targetScope === 'chapter' && effectiveChapterId
            ? { chapterId: effectiveChapterId }
            : {}),
        });
        const nextScope = res?.result?.unit?.scope ?? targetScope;
        setActiveScope(nextScope);
        showToast(
          targetScope === 'chapter'
            ? t('agent.opinionReceipt.scopedChapterToast')
            : t('agent.opinionReceipt.promotedGlobalToast'),
          'success',
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(t('agent.opinionReceipt.actionFailed', { message: msg }), 'error');
      } finally {
        setBusyAction(null);
      }
    },
    [
      busyAction,
      effectiveChapterId,
      isReadOnly,
      isSandbox,
      projectPath,
      receipt,
      resolvedLocale,
      retracted,
      showToast,
      t,
    ],
  );

  const handleViewInWritingRules = useCallback(() => {
    if (!receipt) return;
    if (typeof window !== 'undefined') {
      (window as Window & { [WRITING_RULES_TAB_WINDOW_KEY]?: string })[
        WRITING_RULES_TAB_WINDOW_KEY
      ] = 'hindsight';
      window.dispatchEvent(
        new CustomEvent(WRITING_RULES_TAB_INTENT_EVENT, {
          detail: { tab: 'hindsight', unitId: receipt.unitId },
        }),
      );
    }
    setActivePage?.('writing_rules');
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        const tabEl = document.querySelector(
          '[data-testid="wr-tab-hindsight"]',
        ) as HTMLElement | null;
        tabEl?.click();
      });
    }
  }, [receipt, setActivePage]);

  // Silent-by-default: render nothing unless this turn actually retained author feedback.
  if (!receipt) return null;

  const scopeLabel = t(`agent.opinionReceipt.scope.${activeScope}`);
  const isAdultOnly = receipt.ratingScope === 'adult_only';
  const chapterScopeMissing = !effectiveChapterId && activeScope !== 'chapter';

  return (
    <div
      className={`agent-opinion-receipt${expanded ? ' is-expanded' : ''}${retracted ? ' is-retracted' : ''}`}
      data-testid="author-opinion-receipt-pill"
      data-opinion-unit-id={receipt.unitId}
      data-opinion-scope={activeScope}
    >
      <button
        type="button"
        className="agent-opinion-receipt-header"
        aria-expanded={expanded}
        aria-controls={bodyId}
        data-testid="author-opinion-receipt-toggle"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <FluentIcon name={retracted ? 'undo' : 'sparkle'} className="agent-opinion-receipt-icon" />
        <span className="agent-opinion-receipt-label">
          {retracted
            ? t('agent.opinionReceipt.retractedHeader')
            : t('agent.opinionReceipt.headerSummary', { count: storedCount })}
        </span>
        {!expanded && <span className="agent-opinion-receipt-preview">{receipt.summary}</span>}
        <span className="agent-opinion-receipt-trailing">
          <Badge size="small" appearance="tint" color={retracted ? 'subtle' : 'informative'}>
            {scopeLabel}
          </Badge>
          <FluentIcon
            name={expanded ? 'chevronUp' : 'chevronDown'}
            className="agent-opinion-receipt-chevron"
          />
        </span>
      </button>

      <SpringCollapse open={expanded} id={bodyId} className="agent-collapse-host">
        <div className="agent-opinion-receipt-body" data-testid="author-opinion-receipt-body">
          {detailReceipts.length > 1 ? (
            <ul className="agent-opinion-receipt-list" data-testid="author-opinion-receipt-list">
              {detailReceipts.map((item) => (
                <li key={`${item.receiptId}-${item.unitId}`} className="agent-opinion-receipt-item">
                  {item.summary}
                </li>
              ))}
            </ul>
          ) : (
            <p className="agent-opinion-receipt-text">
              {detailReceipts[0]?.summary ?? receipt.summary}
            </p>
          )}
          {receipt.clampedAdultFromGlobal && (
            <p className="agent-opinion-receipt-note">
              {t('agent.opinionReceipt.adultClampedNote')}
            </p>
          )}
          <div className="agent-opinion-receipt-actions">
            {!isReadOnly && !retracted && (
              <>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="undo" />}
                  disabled={busyAction !== null || !receipt.retractable}
                  data-testid="opinion-receipt-retract-btn"
                  onClick={() => void handleRetract()}
                >
                  {t('agent.opinionReceipt.retractAction')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="documentText" />}
                  disabled={busyAction !== null || activeScope === 'chapter' || !effectiveChapterId}
                  title={
                    chapterScopeMissing
                      ? t('agent.opinionReceipt.chapterScopeUnavailable')
                      : undefined
                  }
                  data-testid="opinion-receipt-chapter-btn"
                  onClick={() => void handlePromoteScope('chapter')}
                >
                  {t('agent.opinionReceipt.scopeChapterAction')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="globe" />}
                  disabled={busyAction !== null || activeScope === 'global' || isAdultOnly}
                  title={isAdultOnly ? t('agent.opinionReceipt.adultGlobalBlocked') : undefined}
                  data-testid="opinion-receipt-global-btn"
                  onClick={() => void handlePromoteScope('global')}
                >
                  {t('agent.opinionReceipt.promoteGlobalAction')}
                </Button>
              </>
            )}
            <Button
              type="button"
              size="small"
              appearance="subtle"
              className="agent-opinion-receipt-view-btn"
              icon={<FluentIcon name="eye" />}
              data-testid="opinion-receipt-view-btn"
              onClick={handleViewInWritingRules}
            >
              {t('agent.opinionReceipt.viewAction')}
            </Button>
          </div>
        </div>
      </SpringCollapse>
    </div>
  );
}
